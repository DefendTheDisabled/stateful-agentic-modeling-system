/**
 * Session Access Layer — Core Session Access Logic (§5.8)
 *
 * Opens and caches a read-only connection to OpenCode's session SQLite.
 * Implements the 4 session tool functions.
 * Implements hybrid search (FTS5 from sams.db + vec0 from sams.db, fused via RRF).
 *
 * ⚠ OpenCode DB is READ-ONLY — SAMS never writes to it (§5.8, §2.6)
 * ⚠ OpenCode DB has NO FTS5 — keyword search uses SAMS-managed session_content_fts in sams.db
 * ⚠ At search time, SAMS queries its own indexes — OpenCode DB is only used at index time and for metadata
 * ⚠ Message role is in json_extract(message.data, '$.role') — values: 'user' or 'assistant'
 * ⚠ Text content is in part table: json_extract(part.data, '$.type') = 'text', json_extract(part.data, '$.text')
 * ⚠ Timestamps: message.time_created is Unix epoch in milliseconds
 * ⚠ Session tools do NOT participate in SAMS scoring, injection, or accessibility dynamics (Principle 10)
 */

import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import type {
  SessionListParams, SessionListResult,
  SessionReadParams, SessionMessage,
  SessionSearchParams, SessionSearchResult,
  SessionInfoParams, SessionInfoResult,
  EmbeddingProvider,
  ResolvedProject,
  MeaningSkipped, SemanticUnavailableInfo,
} from '../types.js';
import {
  SESSION_SEARCH_RRF_K, SESSION_CONTENT_PREVIEW_LENGTH, SESSION_SEARCH_MAX_RESULTS, VEC0_MAX_K,
  SESSION_EXCERPT_LABEL_BYTES, SESSION_EXCERPT_WINDOW_BYTES,
} from '../constants.js';
import { selectPassages } from '../plugin/passages.js';
import type { SamsConfig } from '../plugin/config.js';
import { sanitizeFTS5Query } from '../utils/fts5.js';
import { toSqliteUtcBound } from '../utils/date-bounds.js';
import { samsDebug } from '../core/debug.js';
import { hostXdgDir } from '../plugin/config.js';
import {
  allOnce,
  bindSessionSource,
  catalogShape,
  directoryCandidateSql,
  getOnce,
  ProjectLabeler,
  SessionOwnership,
  sessionSourceKey,
} from './session-directory.js';
import { readScopeProgress } from './session-classification.js';
import { queryVector, queryLossFields, type QueryVectorResult } from '../embedding/query.js';
import { eligibleCutSql } from '../embedding/vector-space.js';
import { scopedNearest } from '../embedding/vec0-nearest.js';
import { requestSpaceId } from '../embedding/space-readers.js';
import { searchMeaningVerdict } from '../core/search-scope.js';
import { admitDatabaseFrom, admitRemoteDatabase } from '../core/remote-admission.js';
import { anyNomicFamily, consumerReadTable, defaultReaderSpaceResolver, requestSpaceFor,
  type ReaderSpaceResolver, type RequestSpace } from '../embedding/space-readers.js';

// ─── Module-level cached connection ────────────────────────────

let cachedSessionDb: Database | null = null;
let sessionDbAttempted = false;

/**
 * Resolve the filesystem path to OpenCode's session DB.
 *
 * Honors the OPENCODE_DB environment override (absolute path) when set — the same
 * override OpenCode itself uses to relocate/rename its session DB. This keeps SAMS
 * reading the SAME DB the host writes, which matters for isolated builds (e.g. the
 * v1.17.11 staging build that points OPENCODE_DB at opencode-migration.db). When the
 * override is unset (default installs, and at cutover once the override is dropped),
 * falls back to {XDG_DATA_HOME || <home>/.local/share}/opencode/opencode.db, as the host does.
 *
 * Returns null when neither an override nor a usable data home is available.
 */
export function resolveOpenCodeDbPath(environment: NodeJS.ProcessEnv = process.env): string | null {
  const override = environment.OPENCODE_DB;
  if (override && override.trim().length > 0) return override;

  // CP-stm-092 P6: the host's rule, XDG_DATA_HOME || <home>/.local/share, on every platform.
  const dataHome = hostXdgDir('data', environment);

  if (!dataHome) return null;

  return join(dataHome, 'opencode', 'opencode.db');
}

/**
 * Discover and open read-only connection to OpenCode session DB.
 * Path: OPENCODE_DB override, else {XDG_DATA_HOME}/opencode/opencode.db
 * Opens lazily on first call, cached thereafter.
 * Returns null if DB not found or cannot be opened.
 *
 * ⚠ PRAGMA query_only = ON prevents accidental writes
 * ⚠ busy_timeout = 2000 prevents blocking on concurrent OpenCode writes
 */
export function openSessionDb(): Database | null {
  if (cachedSessionDb) return cachedSessionDb;
  if (sessionDbAttempted) return null;

  sessionDbAttempted = true;

  const dbPath = resolveOpenCodeDbPath();
  if (!dbPath) return null;

  try {
    const db = new Database(dbPath, { readonly: true });
    db.exec('PRAGMA query_only = ON');
    db.exec('PRAGMA busy_timeout = 2000');

    // Verify the session table exists
    const check = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='session'"
    ).get();
    if (!check) {
      db.close();
      return null;
    }

    // CP-stm-094 E2: the actual store address, captured at this open.
    bindSessionSource(db, dbPath);
    cachedSessionDb = db;
    return db;
  } catch (err) {
    samsDebug.warn('session-access', `Cannot open OpenCode session DB at ${dbPath}`, {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** CP-stm-079 C-B3: OpenCode is the authority; absence/error never means root. */
export function getSessionParentStatus(sessionDb: Database | null, sessionId: string): 'child' | 'root' | 'unknown' {
  if (sessionDb === null) return 'unknown';
  try {
    const row = sessionDb.query<{ parent_id: string | null }, [string]>(
      'SELECT parent_id FROM session WHERE id = ?',
    ).get(sessionId);
    if (!row) return 'unknown';
    return row.parent_id === null ? 'root' : 'child';
  } catch {
    return 'unknown';
  }
}

// ─── Project Scoping ───────────────────────────────────────────

/**
 * Resolve the OpenCode project_id for the current project path.
 * ⚠ Required for project scoping — without this, session tools would expose
 *   ALL projects' sessions (audit fix: GPT HIGH #5).
 * Returns null if project not found in OpenCode's DB.
 */
export function resolveOpenCodeProjectId(
  sessionDb: Database,
  projectPath: string,
): string | null {
  try {
    // OpenCode stores project worktree paths in the project table
    // Normalize path separators for cross-platform matching
    const normalized = projectPath.replace(/\\/g, '/');
    const row = sessionDb.query<{ id: string }, [string, string]>(
      `SELECT id FROM project WHERE worktree = ? OR worktree = ?`
    ).get(normalized, projectPath);
    return row?.id ?? null;
  } catch {
    return null;
  }
}

// ─── Latest user-message agent (CP-051 C3.2) ──────────────────

/**
 * Resolve a session's real agent identity from its most recent user message in the
 * OpenCode session DB (CP-051 C3.2 — ordering-independent fallback for system.transform).
 *
 * The Task tool persists the child's first user message carrying `info.agent = <agent name>`
 * BEFORE the prompt loop runs (prompt.ts createUserMessage), so by the time any transform
 * fires the agent name is queryable here even when the in-memory session tree still holds
 * the 'unknown'/'primary' placeholder (Defect B). Mirrors the json_extract pattern used by
 * sessionList/sessionInfo. Skips SAMS's own injected blocks (agent = 'sams') and, CP-stm-078
 * §4.9, stored notices of any producer (`$.notice` set): a notice copies the latest user
 * message's agent, but it is not a user message.
 *
 * @param sessionDb - Read-only OpenCode session database connection
 * @param sessionId - OpenCode session id
 * @returns the real agent name, or null when no qualifying user message exists
 */
export function getLatestUserAgent(
  sessionDb: Database,
  sessionId: string,
): string | null {
  try {
    const row = sessionDb.query<{ agent: string | null }, [string]>(`
      SELECT json_extract(data, '$.agent') AS agent
      FROM message
      WHERE session_id = ?
        AND json_extract(data, '$.role') = 'user'
        AND json_extract(data, '$.agent') IS NOT NULL
        AND json_extract(data, '$.agent') != ''
        AND json_extract(data, '$.agent') != 'sams'
        AND json_extract(data, '$.notice') IS NULL
      ORDER BY time_created DESC, id DESC
      LIMIT 1
    `).get(sessionId);
    return row?.agent ?? null;
  } catch (err) {
    samsDebug.warn('session-access', 'getLatestUserAgent query failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// ─── Project Filter Resolution (CP-037 C-15) ──────────────────

/**
 * Resolve a project filter parameter to actionable project metadata.
 * Resolution chain: undefined → current project, 'all' → fan-out,
 * name → path → UUID → error.
 *
 * Name resolution uses .all() (not unique) and returns ambiguity error if >1 match.
 *
 * @param project - Project filter: undefined (current), 'all', name, path, or UUID
 * @param currentProject - Current project metadata
 * @param federationDb - Federation database for cross-project lookups (null = current-only)
 * @param sessionDb - OpenCode session database for project ID resolution (null = no OpenCode ID)
 */
export function resolveProjectFilter(
  project: string | undefined,
  currentProject: {
    projectPath: string;
    projectName: string;
    samsProjectUuid: string;
  },
  federationDb: Database | null,
  sessionDb: Database | null,
): ResolvedProject {
  // undefined or empty → current project
  if (!project || project.trim() === '') {
    const opencodeProjectId = sessionDb
      ? resolveOpenCodeProjectId(sessionDb, currentProject.projectPath)
      : null;
    return {
      scope: 'current',
      projectPath: currentProject.projectPath,
      samsDbPath: join(currentProject.projectPath, '.state', 'sams.db'),
      samsProjectUuid: currentProject.samsProjectUuid,
      opencodeProjectId,
      projectName: currentProject.projectName,
    };
  }

  // Normalize once — trim whitespace, prepare path normalization
  const input = project.trim();

  // 'all' → fan-out (case-insensitive)
  if (input.toLowerCase() === 'all') {
    return { scope: 'all' };
  }

  // Named resolution — needs federationDb
  if (!federationDb) {
    return { error: 'Federation database not available for cross-project resolution' };
  }

  // Helper to build ResolvedProject from a federation row
  const fromFedRow = (row: { id: string; name: string; path: string; db_relative: string }): ResolvedProject => {
    const samsDbPath = join(row.path, row.db_relative);
    const opencodeProjectId = sessionDb ? resolveOpenCodeProjectId(sessionDb, row.path) : null;
    return {
      scope: 'single',
      projectPath: row.path,
      samsDbPath,
      samsProjectUuid: row.id,
      opencodeProjectId,
      projectName: row.name,
    };
  };

  try {
    // Try name match (MUST use .all() for ambiguity detection)
    const nameMatches = federationDb.query<
      { id: string; name: string; path: string; db_relative: string },
      [string]
    >(
      'SELECT id, name, path, db_relative FROM projects WHERE name = ? AND active = 1'
    ).all(input);

    if (nameMatches.length > 1) {
      const details = nameMatches.map(m => `"${m.name}" (path: ${m.path}, uuid: ${m.id})`).join(', ');
      return { error: `Ambiguous project name '${input}': ${nameMatches.length} matches found: ${details}. Use path or UUID to disambiguate.` };
    }

    if (nameMatches.length === 1) {
      return fromFedRow(nameMatches[0]);
    }

    // Try path match (normalize separators for cross-platform)
    const normalizedInput = input.replace(/\\/g, '/');
    const pathMatch = federationDb.query<
      { id: string; name: string; path: string; db_relative: string },
      [string, string]
    >(
      "SELECT id, name, path, db_relative FROM projects WHERE (path = ? OR REPLACE(path, '\\', '/') = ?) AND active = 1"
    ).get(input, normalizedInput);

    if (pathMatch) {
      return fromFedRow(pathMatch);
    }

    // Try UUID match
    const uuidMatch = federationDb.query<
      { id: string; name: string; path: string; db_relative: string },
      [string]
    >(
      'SELECT id, name, path, db_relative FROM projects WHERE id = ? AND active = 1'
    ).get(input);

    if (uuidMatch) {
      return fromFedRow(uuidMatch);
    }

    return { error: `Project '${input}' not found in federation` };
  } catch (err) {
    samsDebug.warn('session-access', 'resolveProjectFilter federation query failed', {
      input,
      error: err instanceof Error ? err.message : String(err),
    });
    return { error: `Federation query failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Build a reverse mapping from OpenCode project_id → SAMS project name.
 * Used for 'all' mode in session_list to annotate each session with its project name.
 */
export function buildProjectNameMap(
  federationDb: Database | null,
  sessionDb: Database,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!federationDb) return map;

  try {
    const projects = federationDb.prepare(
      'SELECT id, name, path FROM projects WHERE active = 1'
    ).all() as Array<{ id: string; name: string; path: string }>;

    for (const p of projects) {
      const ocId = resolveOpenCodeProjectId(sessionDb, p.path);
      if (ocId) {
        map.set(ocId, p.name);
      }
    }
  } catch {
    // Federation DB may not be available
  }

  return map;
}

// ─── CP-stm-094 E4: current/named session scope ───────────────

/** A target project's admitted-own scope for session_list (current or named). */
export interface SessionListScope {
  ownership: SessionOwnership;
  /** The target database's own-certified session ids. */
  ownIds: readonly string[];
}

/** Own-certified session ids of a SAMS database; a missing/incompatible catalog is an error, never "none". */
export function readOwnSessionIds(samsDb: Database): string[] {
  const shape = catalogShape(samsDb);
  if (shape !== 'present') {
    throw new Error(`Session ownership catalog ${shape} in this project's index (CP-stm-094 E): session scope unavailable until a current SAMS window opens the project`);
  }
  return allOnce<{ session_id: string }>(samsDb,
    'SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL',
  ).map(r => r.session_id);
}

/**
 * Where a list scope's ownership comes from (CP-stm-094 audit M-E4). `current` is the running
 * project's own ownership object - the one its indexer uses - so listing and indexing take one
 * tenure decision; `tenureExpected` is the runtime rule (a selected federation, even one
 * unavailable now, expects recorded tenure) for any object this builder must construct.
 */
export interface SessionListOwnershipSource {
  current: SessionOwnership | null;
  tenureExpected: () => boolean;
}

/**
 * Build the current/named scope for a resolved project: its start directory (with its recorded
 * tenure from the federation) and its own-certified ids. `localSamsDb` serves the current scope;
 * a named target's own `sams.db` is opened read-only. Returns an error message instead of
 * falling back to an unscoped list.
 */
export function buildSessionListScope(
  resolved: ResolvedProject,
  sessionDb: Database,
  localSamsDb: Database,
  federationDb: Database | null,
  source: SessionListOwnershipSource,
): SessionListScope | { error: string } {
  if ('error' in resolved) return { error: resolved.error };
  if (resolved.scope === 'all') return { error: 'all scope has no single-project session scope' };
  const ownership = resolved.scope === 'current' && source.current
    ? source.current
    : new SessionOwnership({
      projectPath: resolved.projectPath,
      sourceKey: sessionSourceKey(sessionDb),
      projectUuid: () => resolved.samsProjectUuid || null,
      federation: () => federationDb,
      tenureExpected: source.tenureExpected,
    });
  if (!ownership.currentKey) {
    return { error: `Project '${resolved.projectName}' has no supported absolute directory for session scope: ${resolved.projectPath}` };
  }
  try {
    if (resolved.scope === 'current') return { ownership, ownIds: readOwnSessionIds(localSamsDb) };
    admitDatabaseFrom(federationDb, resolved.samsDbPath);
    admitRemoteDatabase(resolved.samsDbPath);
    if (!existsSync(resolved.samsDbPath)) return { error: `Target sams.db not found: ${resolved.projectName}` };
    const target = new Database(resolved.samsDbPath, { readonly: true });
    try {
      target.exec('PRAGMA busy_timeout = 2000');
      return { ownership, ownIds: readOwnSessionIds(target) };
    } finally {
      target.close();
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// ─── Row interfaces for OpenCode queries ───────────────────────

/** Raw row from OpenCode session table */
interface SessionRow {
  id: string;
  title: string | null;
}

/** Aggregated message stats for a session */
interface SessionStatsRow {
  session_id: string;
  message_count: number;
  first_date: string;
  last_date: string;
}

/** Raw message row from OpenCode */
interface MessageRow {
  id: string;
  session_id: string;
  data: string;
  time_created: number;
}

/** Raw part row from OpenCode */
interface PartRow {
  id: string;
  message_id: string;
  session_id: string;
  data: string;
}

/** Row shape from session_content_fts BM25 query */
interface FTSHitRow {
  rowid: number;
  rank: number;
  session_id: string;
  message_id: number;
  chunk_index: number;
}

/** Row shape from session_message_embeddings for metadata lookup */
interface EmbeddingMetaRow {
  id: number;
  session_id: string;
  message_index: number;
  chunk_index: number;
  role: string;
  content_preview: string | null;
}

/** Row shape from vec0 distance query */
interface VecHitRow {
  rowid: number;
  distance: number;
}

// ─── session_list ──────────────────────────────────────────────

/**
 * List sessions with metadata (§5.8 session_list).
 * Queries OpenCode's session table directly.
 * Joins message table for counts and date range.
 * Extracts agent names from message.data JSON.
 *
 * @param sessionDb - Read-only OpenCode session database connection
 * @param params - Filter/limit parameters
 * @returns Array of session metadata results
 */
export function sessionList(
  sessionDb: Database,
  params: SessionListParams,
  /**
   * CP-stm-094 E4: current/named scope - the target's current directory (tenure-checked) UNION its
   * own-certified session ids present in this host store. Null/undefined: explicit all-host listing.
   */
  scope?: SessionListScope | null,
  options?: {
    /** Uniform project name for all results (current/single scope) */
    projectName?: string;
    /** Map from OpenCode project_id → SAMS project name (all scope; legacy fallback) */
    projectNameMap?: Map<string, string>;
    /** CP-stm-094 E4: all-scope labels from each session's own directory and recorded tenure. */
    labeler?: ProjectLabeler | null;
  },
): SessionListResult[] {
  const limit = params.limit ?? 50;
  // Date bounds are converted to the stored SQLite UTC form the query compares (state-model:890).
  // They are computed before the try below, whose catch returns [], so an unparseable value
  // reaches the caller as an error instead of an empty list.
  const fromBound = params.from_date ? toSqliteUtcBound(params.from_date, 'lower', 'from_date') : undefined;
  const toBound = params.to_date ? toSqliteUtcBound(params.to_date, 'upper', 'to_date') : undefined;

  try {
    // Build WHERE clauses for date filtering + project scoping + origin filtering
    const conditions: string[] = [];
    const queryParams: (string | number)[] = [];

    // ⚠ Project scoping (CP-stm-094 E4, replacing CP-040's repository id): the target's directory
    // candidates (a superset, validated per row below) UNION its own-certified session ids.
    if (scope) {
      conditions.push(`(s.id IN (SELECT value FROM json_each(?)) OR ${directoryCandidateSql('s.directory', scope.ownership.platform)} IN (SELECT value FROM json_each(?)))`);
      queryParams.push(JSON.stringify(scope.ownIds), JSON.stringify(scope.ownership.candidateDirectoryValues()));
    }

    if (fromBound) {
      conditions.push("datetime(m_stats.first_ts / 1000, 'unixepoch') >= ?");
      queryParams.push(fromBound);
    }
    if (toBound) {
      conditions.push("datetime(m_stats.last_ts / 1000, 'unixepoch') <= ?");
      queryParams.push(toBound);
    }

    // CP-037: Origin filter — derived from parent_id
    if (params.origin === 'direct') {
      conditions.push('s.parent_id IS NULL');
    } else if (params.origin === 'delegated') {
      conditions.push('s.parent_id IS NOT NULL');
    }

    const whereClause = conditions.length > 0
      ? `WHERE ${conditions.join(' AND ')}`
      : '';

    // Query sessions with message stats, parent_id for origin, and project_id for name mapping
    // message.data is JSON with $.role and $.agent fields
    const sql = `
      SELECT
        s.id AS session_id,
        COALESCE(s.title, '') AS title,
        s.parent_id,
        s.project_id AS oc_project_id,
        s.directory AS directory,
        s.time_created AS session_created,
        COALESCE(m_stats.msg_count, 0) AS message_count,
        COALESCE(datetime(m_stats.first_ts / 1000, 'unixepoch'), '') AS first_date,
        COALESCE(datetime(m_stats.last_ts / 1000, 'unixepoch'), '') AS last_date
      FROM session s
      LEFT JOIN (
        SELECT
          session_id,
          COUNT(*) AS msg_count,
          MIN(time_created) AS first_ts,
          MAX(time_created) AS last_ts
        FROM message
        GROUP BY session_id
      ) m_stats ON m_stats.session_id = s.id
      ${whereClause}
      ORDER BY m_stats.last_ts DESC
      ${scope ? '' : 'LIMIT ?'}
    `;

    if (!scope) queryParams.push(limit);

    type ListRow = {
      session_id: string;
      title: string;
      parent_id: string | null;
      oc_project_id: string;
      directory: string | null;
      session_created: number | null;
      message_count: number;
      first_date: string;
      last_date: string;
    };
    let rows: ListRow[];
    if (scope) {
      // CP-stm-094 E4: the SQL directory arm is a superset; keep own-certified ids and rows whose
      // directory/tenure attribution is this project's, stopping at the limit (dates/origin kept).
      // An uncached statement, finalized here: in Bun 1.3.14 leaving a cached `query()` statement
      // mid-iteration (the early break at the limit) makes its next iterate() fail with SQLITE_MISUSE.
      const own = new Set(scope.ownIds);
      rows = [];
      const statement = sessionDb.prepare<ListRow, (string | number)[]>(sql);
      try {
        for (const row of statement.iterate(...queryParams)) {
          if (own.has(row.session_id) || scope.ownership.attribute(row.directory, row.session_created).kind === 'own') {
            rows.push(row);
            if (rows.length >= limit) break;
          }
        }
      } finally {
        statement.finalize();
      }
    } else {
      rows = sessionDb.query<ListRow, (string | number)[]>(sql).all(...queryParams);
    }

    // For each session, extract distinct agent names from message data
    const agentQuery = sessionDb.query<{ agent: string }, [string]>(`
      SELECT DISTINCT json_extract(data, '$.agent') AS agent
      FROM message
      WHERE session_id = ?
        AND json_extract(data, '$.agent') IS NOT NULL
        AND json_extract(data, '$.agent') != ''
    `);

    return rows.map(row => {
      const agentRows = agentQuery.all(row.session_id);
      // CP-037: Resolve project_name from uniform name or lookup map. CP-stm-094 E4: in all scope,
      // the session's own directory and recorded tenure name it; unknown history stays unknown.
      const projectName = options?.projectName
        ?? (options?.labeler ? options.labeler.label(row.directory, row.session_created)?.name : undefined)
        ?? (options?.labeler ? undefined : options?.projectNameMap?.get(row.oc_project_id))
        ?? '';
      return {
        session_id: row.session_id,
        title: row.title,
        message_count: row.message_count,
        first_date: row.first_date,
        last_date: row.last_date,
        agents: agentRows.map(a => a.agent),
        project_name: projectName,
        origin: (row.parent_id ? 'delegated' : 'direct') as 'direct' | 'delegated',
        parent_id: row.parent_id ?? undefined,
      };
    });
  } catch (err) {
    samsDebug.warn('session-access', 'session_list failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

// ─── session_read ──────────────────────────────────────────────

/**
 * Read messages from a session (§5.8 session_read).
 * Queries OpenCode's message + part tables.
 * Extracts role from message.data, text from part.data (type='text').
 * Supports SQL-window pagination, role selection, and part-level content filtering.
 * Offset counts role-matched source rows before part filtering; filtered pages can be
 * short or empty without proving exhaustion. For an unchanged, quiescent session,
 * session_info.message_count is a safe complete-read limit from offset 0. The calls
 * do not share an atomic snapshot, so active-session callers repeat after quiescence.
 *
 * @param sessionDb - Read-only OpenCode session database connection
 * @param params - Session ID, pagination, and filter parameters
 * @returns Array of session messages ordered chronologically
 */
export function sessionRead(
  sessionDb: Database,
  params: SessionReadParams,
): SessionMessage[] {
  const limit = params.limit ?? 100;
  const offset = params.offset ?? 0;

  try {
    const rawRole: unknown = (params as unknown as { role?: unknown }).role;
    let requestedRole: 'user' | 'assistant' | undefined;
    if (rawRole === undefined) requestedRole = undefined;
    else if (rawRole === 'user' || rawRole === 'assistant') requestedRole = rawRole;
    else return [];

    // Get messages for the session, ordered chronologically
    // Filter to user/assistant roles only
    const messageSql = `
      SELECT
        m.id,
        m.session_id,
        m.data,
        m.time_created
      FROM message m
      WHERE m.session_id = ?
        AND json_extract(m.data, '$.role') IN (?, ?)
      ORDER BY m.time_created ASC, m.id ASC
      LIMIT ? OFFSET ?
    `;

    // One bound value per slot: a requested role fills both; omission admits both.
    const roleA = requestedRole ?? 'user';
    const roleB = requestedRole ?? 'assistant';

    const messages = sessionDb.query<MessageRow, [string, string, string, number, number]>(messageSql)
      .all(params.session_id, roleA, roleB, limit, offset);

    if (messages.length === 0) return [];

    // For each message, gather text parts
    // ⚠ ORDER BY required for deterministic multi-part concatenation (audit fix: GPT MEDIUM #7)
    const partSql = `
      SELECT
        p.id,
        p.message_id,
        p.session_id,
        p.data
      FROM part p
      WHERE p.message_id = ?
        AND p.session_id = ?
        AND json_extract(p.data, '$.type') = 'text'
      ORDER BY p.time_created ASC, p.id ASC
    `;
    const partQuery = sessionDb.query<PartRow, [string, string]>(partSql);

    const results: SessionMessage[] = [];

    for (const msg of messages) {
      let msgData: { role?: string; agent?: string; modelID?: string; model?: { modelID?: string } };
      try {
        msgData = JSON.parse(msg.data);
      } catch {
        continue;
      }

      const role = msgData.role as 'user' | 'assistant';
      if (role !== 'user' && role !== 'assistant') continue;

      // Gather text content from parts
      const parts = partQuery.all(msg.id, msg.session_id);
      const textParts: string[] = [];
      let hasSynthetic = false;

      for (const part of parts) {
        try {
          const partData = JSON.parse(part.data);
          if (partData.type !== 'text' || !partData.text) continue;
          const isSynthetic = partData.synthetic === true;
          if (isSynthetic) hasSynthetic = true;
          if (isSynthetic && params.exclude_synthetic === true) continue;
          textParts.push(partData.text);
        } catch {
          // Skip malformed part data
        }
      }

      // Apply textless filtering to returned content after applicable part filtering.
      if (textParts.length === 0 && params.exclude_textless_messages) continue;

      const content = textParts.join('\n');
      const timestamp = new Date(msg.time_created).toISOString();
      const model = role === 'user'
        ? msgData.model?.modelID || undefined
        : msgData.modelID || undefined;

      results.push({
        message_id: msg.id,
        role,
        timestamp,
        content,
        agent: msgData.agent || undefined,
        model,
        // Emitted only when synthetic filtering is on, so unfiltered callers see no new field.
        ...(params.exclude_synthetic === true ? { has_synthetic: hasSynthetic } : {}),
      });
    }

    return results;
  } catch (err) {
    samsDebug.warn('session-access', 'session_read failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

// ─── session_search ────────────────────────────────────────────

/**
 * Intermediate result during RRF fusion for session search.
 * Groups results by (session_id, message_index).
 */
interface SessionFusionCandidate {
  /** Compound key: session_id + message_index */
  key: string;
  session_id: string;
  message_index: number;
  role: string;
  content_preview: string;
  fts_rank: number | null;
  vec_rank: number | null;
  rrf_score: number;
  match_type: 'keyword' | 'semantic' | 'both';
  /** Best embedding row id for metadata lookup */
  embedding_row_id: number;
  /** CP-stm-099 Part D: the message's best FTS chunk and best vector chunk (rowid = session_message_embeddings.id);
   *  kept for the excerpt only, never read by ranking. */
  fts_row_id: number | null;
  vec_row_id: number | null;
}

/** CP-stm-099 Part D (CP §3.5): the requested list position (0-based); non-finite or negative is 0, a fraction is floored. */
export function sessionSearchOffset(params: Pick<SessionSearchParams, 'offset'>): number {
  const raw = params.offset;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/** CP-stm-099 Part D (CP §7): one passage, window 300 bytes, label 60; the pair is at most 368 bytes. */
const SESSION_EXCERPT_OPTIONS = {
  window: SESSION_EXCERPT_WINDOW_BYTES, maxPassages: 1, labelBytes: SESSION_EXCERPT_LABEL_BYTES,
  totalBytes: SESSION_EXCERPT_WINDOW_BYTES + 8 + SESSION_EXCERPT_LABEL_BYTES,
};

/**
 * CP-stm-099 Part D: the excerpt of a returned message - the passage, of its best FTS chunk and its best vector chunk,
 * that shows the query's words, the higher gain winning and ties going to the lower chunk_index. Chunk texts are read
 * by rowid from this (the producing) database, inside the caller's read; a chunk without a live metadata row in
 * `chunkIndexOf` is not read. null when neither chunk shows a query word: the caller keeps the stored preview.
 */
function matchedExcerpt(
  samsDb: Database, query: string, rowIds: ReadonlyArray<number | null>, chunkIndexOf: ReadonlyMap<number, number>,
): { text: string; heading?: string } | null {
  let best: { text: string; heading?: string; gain: number; chunk: number } | null = null;
  const seen = new Set<number>();
  for (const id of rowIds) {
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    const chunk = chunkIndexOf.get(id);
    if (chunk === undefined) continue;
    let content: string | undefined;
    try {
      content = samsDb.query<{ content: string }, [number]>('SELECT content FROM session_content_fts WHERE rowid = ?').get(id)?.content;
    } catch {
      content = undefined; // no FTS text: this chunk offers no excerpt
    }
    if (typeof content !== 'string' || content === '') continue;
    const selection = selectPassages(content, query, SESSION_EXCERPT_OPTIONS);
    const gain = selection.spans[0]?.gain ?? 0;
    if (selection.basis !== 'terms' || selection.parts.length === 0 || gain <= 0) continue;
    if (!best || gain > best.gain || (gain === best.gain && chunk < best.chunk)) {
      best = { text: selection.parts[0].text, heading: selection.parts[0].heading, gain, chunk };
    }
  }
  if (!best) return null;
  return best.heading !== undefined ? { text: best.text, heading: best.heading } : { text: best.text };
}

/**
 * Hybrid search across session messages (§5.8 session_search).
 *
 * Keyword: query SAMS's session_content_fts (BM25)
 * Semantic: query SAMS's vec_session_messages (cosine similarity)
 * Fuse via RRF when both available (K=SESSION_SEARCH_RRF_K=60)
 * Falls back to keyword-only or semantic-only when one is unavailable.
 *
 * ⚠ Search queries SAMS's indexes in sams.db, NOT OpenCode's DB
 * ⚠ Results grouped by (session_id, message_index) — different chunks merge
 * ⚠ RRF score = Σ 1/(K + rank) for each source where result appears
 *
 * @param sessionDb - Read-only OpenCode session DB (for content retrieval if needed)
 * @param samsDb - SAMS database with session_content_fts and vec_session_messages
 * @param embeddingProvider - Embedding provider for semantic search (null = keyword-only)
 * @param params - Search parameters (query, optional session_id filter, limit)
 * @returns Promise resolving to ranked search results
 */
export async function sessionSearch(
  sessionDb: Database,
  samsDb: Database,
  embeddingProvider: EmbeddingProvider | null,
  params: SessionSearchParams,
  config?: SamsConfig, // CP-050 (1e): session_search_max_results authority (constant fallback)
  options?: SessionSearchScopeOptions,
): Promise<SessionSearchResult[]> {
  return (await sessionSearchDetailed(sessionDb, samsDb, embeddingProvider, params, config, options)).results;
}

/**
 * CP-stm-094 E4 - how a search is held to the target's admitted-own sessions.
 *
 * - `filter`: the eligible-row subquery (own certificate join) before FTS LIMIT / vec k. Always
 *   used when the database holds any non-own indexed session (mixed scope).
 * - `boundary`: all-own proved in this read snapshot; the subquery keeps only rows with metadata,
 *   without the catalog join.
 * - `overfetch`: all-own proved; no subquery; FTS LIMIT and vec k grow by SESSION_SCOPE_OVERFETCH
 *   (within CP-080's k clamp) and physical orphans (no metadata) are dropped. Orphans can displace
 *   own hits: an elected recall trade, never a scope permission.
 */
export type SessionScopeVariant = 'filter' | 'boundary' | 'overfetch';

/** Pre-registered (CP-stm-094 G-E, before any measurement): extra rows the no-boundary arm reads. */
export const SESSION_SCOPE_OVERFETCH = 16;

/** The all-own arm this build uses; chosen by the G-E measurement (see the CP-094 implementation report). */
export const SESSION_SCOPE_ALL_OWN_VARIANT: SessionScopeVariant = 'boundary';

export interface SessionSearchScopeOptions {
  /** CP107 P7: narrow, never broaden, the certified-own set. Native adapter discloses withheld sessions. */
  excludedSessionIds?: readonly string[];
  /** Measurement/test seam: the all-own arm to use (mixed scope always filters). */
  allOwnVariant?: SessionScopeVariant;
  /** Diagnostics: which arm ran and whether all-own was proved. */
  onScope?: (info: { variant: SessionScopeVariant; allOwn: boolean; proofMs: number }) => void;
  /** CP-stm-108: test seam for the 8B query provider (production: providerForSpace on the call's provider). */
  spaceResolver?: ReaderSpaceResolver;
}

/**
 * CP-stm-108 §12.7, one query space per request (session 3, ISC 14066). Only the home searched with a provider has a
 * meaning arm (other homes are keyword-only), so it alone decides: the 8B when its sessions consumer is active in it and
 * the 8B query vector arrives; otherwise nomic, read from the active or retained legacy family. Unswitched homes take
 * today's single nomic call. With no nomic family left, the 8B loss is the call's result.
 */
async function embedSessionRequest(
  samsDb: Database, embeddingProvider: EmbeddingProvider, query: string, resolver?: ReaderSpaceResolver,
): Promise<{ result: QueryVectorResult; space: RequestSpace }> {
  const space = requestSpaceFor([samsDb], 'sessions'), spaceId = requestSpaceId(space);
  if (spaceId) {
    const served = (resolver ?? defaultReaderSpaceResolver(embeddingProvider))(spaceId);
    const result: QueryVectorResult = served.provider ? await queryVector(served.provider, query, 'session_search')
      : { vector: null, space: null, meaning_skipped: { reason: served.reason } };
    if (result.vector && result.space?.spaceId === spaceId) return { result, space };
    if (!anyNomicFamily([samsDb], 'sessions')) return { result: { ...result, vector: null }, space };
  }
  return { result: await queryVector(embeddingProvider, query, 'session_search'), space: 'nomic' };
}

/** E4 transient wrapper condition: a recorded readable-source classification pass with pending sessions. */
export interface SessionIndexScope {
  state: 'partial';
  /** null: the progress record could not be read (unknown, not zero). */
  pending_sessions: number | null;
}

export class SessionScopeUnavailableError extends Error {
  constructor(readonly shape: 'missing' | 'incompatible') {
    super(`Session ownership catalog ${shape} in this project's index (CP-stm-094 E): session search scope unavailable until a current SAMS window opens the project`);
    this.name = 'SessionScopeUnavailableError';
  }
}

/** Every indexed session of this database is own-certified (one read; same snapshot as the query). */
function proveAllOwn(samsDb: Database): boolean {
  const row = getOnce<{ mixed: number }>(samsDb, `
    SELECT EXISTS (
      SELECT 1 FROM (SELECT DISTINCT session_id FROM session_message_embeddings) s
      WHERE NOT EXISTS (
        SELECT 1 FROM session_index_directories d
        WHERE d.session_id = s.session_id AND d.directory_key IS NOT NULL)
    ) AS mixed`);
  return row?.mixed === 0;
}

/** E4: the transient wrapper, only while a recorded readable-source classification pass has pending sessions. */
export function readIndexScope(samsDb: Database): SessionIndexScope | null {
  try {
    const progress = readScopeProgress(samsDb);
    if (progress && progress.state === 'pending' && progress.pending_sessions > 0) {
      return { state: 'partial', pending_sessions: progress.pending_sessions };
    }
    return null;
  } catch {
    return { state: 'partial', pending_sessions: null };
  }
}

export async function sessionSearchDetailed(
  sessionDb: Database,
  samsDb: Database,
  embeddingProvider: EmbeddingProvider | null,
  params: SessionSearchParams,
  config?: SamsConfig,
  options?: SessionSearchScopeOptions,
): Promise<{ results: SessionSearchResult[]; indexScope: SessionIndexScope | null;
  meaning_skipped?: MeaningSkipped; semantic_unavailable?: SemanticUnavailableInfo }> {
  const limit = params.limit ?? config?.session_search_max_results ?? SESSION_SEARCH_MAX_RESULTS;
  // CP-stm-099 Part D: the page is list positions [offset, offset + limit); both arms read to that depth.
  const offset = sessionSearchOffset(params);
  const depth = offset + limit;
  const K = SESSION_SEARCH_RRF_K;

  if (!params.query || params.query.trim() === '') {
    return { results: [], indexScope: null };
  }

  // CP-stm-094 E4: a missing or incompatible ownership catalog is an error, never unscoped search.
  const shape = catalogShape(samsDb);
  if (shape !== 'present') throw new SessionScopeUnavailableError(shape);
  // CP-stm-125 E: a named session of which this index holds no chunk (another project's session, or none) has no result
  // for any query, so answer before the query embedding and both arms: on a copy of state-model's index this case took
  // 3.5 s cold and 0.5 s warm, and a field call 33.8 s. Membership is read when the call starts; the full search reads the
  // index after the query embedding, so a first chunk indexed during that wait is not seen (accepted, CP-stm-125 §13.4).
  // The answer is the search's empty one without query-derived meaning fields, since no meaning search ran; the tool's own
  // availability annotations still apply. A one-shot statement adds no cached query to a short-lived connection.
  if (params.session_id && !getOnce<{ found: number }>(samsDb,
    'SELECT 1 AS found FROM session_message_embeddings WHERE session_id = ? LIMIT 1', params.session_id)) {
    return { results: [], indexScope: readIndexScope(samsDb) };
  }

  try {
    // The query embedding is computed BEFORE the read snapshot: no proof is reused across an await.
    const request = embeddingProvider ? await embedSessionRequest(samsDb, embeddingProvider, params.query, options?.spaceResolver) : null;
    const queryResult: QueryVectorResult = request?.result ?? { vector: null, space: null };
    let queryEmbedding = queryResult.vector;

    const ownSnapshot = !samsDb.inTransaction;
    if (ownSnapshot) samsDb.exec('BEGIN');
    try {
      // CP-stm-108: the request space's family, resolved inside this snapshot. Identifiers come from the legacy constant
      // or a compiled family set, never from input; an unswitched home reads vec_session_messages exactly as before.
      const family = request ? consumerReadTable(samsDb, 'sessions', request.space) : null;
      if (queryEmbedding && !family) {
        queryResult.meaning_skipped = { reason: 'space_not_kept', scope: 'sessions' };
        queryEmbedding = null;
      }
      const vecTable = family?.table ?? 'vec_session_messages', vecColumn = family?.column ?? 'content_embedding';
      if (queryEmbedding) {
        const verdict = searchMeaningVerdict(samsDb, vecTable, queryResult.space, queryEmbedding.length);
        if (verdict.meaning_skipped) queryResult.meaning_skipped = verdict.meaning_skipped;
        if (!verdict.usable) queryEmbedding = null;
      }
      const requested = options?.allOwnVariant ?? SESSION_SCOPE_ALL_OWN_VARIANT;
      const proofStart = performance.now();
      const allOwn = requested !== 'filter' && proveAllOwn(samsDb);
      const variant: SessionScopeVariant = allOwn ? requested : 'filter';
      options?.onScope?.({ variant, allOwn, proofMs: performance.now() - proofStart });
      const extra = variant === 'overfetch' ? SESSION_SCOPE_OVERFETCH : 0;
      // The eligible-row subquery, applied before FTS LIMIT / vec k (CP-080's subquery form).
      const eligible = variant === 'filter'
        ? `SELECT e.id FROM session_message_embeddings e JOIN session_index_directories d
             ON d.session_id = e.session_id AND d.directory_key IS NOT NULL${params.session_id ? ' WHERE e.session_id = ?' : ''}`
        : variant === 'boundary'
          ? `SELECT id FROM session_message_embeddings${params.session_id ? ' WHERE session_id = ?' : ''}`
          : null;

      // ─── Step 1: FTS5 keyword search in sams.db ──────────────────
      const sanitizedQuery = sanitizeFTS5Query(params.query);
      const ftsHits: Map<string, { rank: number; rowid: number; session_id: string; message_index: number; chunk_index: number }> = new Map();

      if (sanitizedQuery) {
        const ftsParams: (string | number)[] = [sanitizedQuery];
        let scopeClause = '';
        // The FTS form of the same eligible set, applied after MATCH and before LIMIT. A bare
        // `rowid IN (subquery)` is offered to FTS5 as a rowid constraint and costs one FTS lookup per
        // eligible row (7.4 s per keyword search on state-model's 80,565-row index, CP-stm-094 G-E);
        // the leading `+` keeps it a filter. `filter`: a certified session (the FTS row's own
        // session_id, written with its metadata row) and a live metadata row; `boundary`: a live
        // metadata row. The metadata lookup below re-checks the certificate for `filter`.
        const liveRow = `+rowid IN (SELECT id FROM session_message_embeddings${params.session_id ? ' WHERE session_id = ?' : ''})`;
        if (variant === 'filter') {
          scopeClause = `AND session_id IN (SELECT session_id FROM session_index_directories WHERE directory_key IS NOT NULL) AND ${liveRow}`;
          if (params.session_id) ftsParams.push(params.session_id);
        } else if (variant === 'boundary') {
          scopeClause = `AND ${liveRow}`;
          if (params.session_id) ftsParams.push(params.session_id);
        } else if (params.session_id) {
          scopeClause = 'AND session_id = ?';
          ftsParams.push(params.session_id);
        }

        if (options?.excludedSessionIds?.length) {
          scopeClause += ' AND +rowid IN (SELECT id FROM session_message_embeddings WHERE session_id NOT IN (SELECT value FROM json_each(?)))';
          ftsParams.push(JSON.stringify(options.excludedSessionIds));
        }

        // session_content_fts columns: session_id (UNINDEXED), message_id (UNINDEXED), chunk_index (UNINDEXED), content
        // rowid matches session_message_embeddings.id
        const ftsSql = `
          SELECT
            rowid,
            rank AS rank,
            session_id,
            message_id AS message_index,
            chunk_index
          FROM session_content_fts
          WHERE content MATCH ?
            ${scopeClause}
          ORDER BY rank
          LIMIT ?
        `;
        ftsParams.push(depth * 3 + extra); // 3× overfetch of the page's depth (+ the elected arm's orphan margin)

        try {
          const ftsRows = samsDb.query<{
            rowid: number;
            rank: number;
            session_id: string;
            message_index: number;
            chunk_index: number;
          }, (string | number)[]>(ftsSql).all(...ftsParams);

          // Assign rank by position (1-based, best BM25 = rank 1)
          ftsRows.forEach((row, idx) => {
            const key = `${row.session_id}:${row.message_index}`;
            // Keep best chunk per message
            if (!ftsHits.has(key) || (idx + 1) < (ftsHits.get(key)!.rank)) {
              ftsHits.set(key, {
                rank: idx + 1,
                rowid: row.rowid,
                session_id: row.session_id,
                message_index: row.message_index,
                chunk_index: row.chunk_index,
              });
            }
          });
        } catch (ftsErr) {
          // FTS5 table may not exist yet — graceful degradation
          samsDebug.warn('session-access', 'session_content_fts query failed', {
            error: ftsErr instanceof Error ? ftsErr.message : String(ftsErr),
          });
        }
      }

      // ─── Step 2: vec0 semantic search in sams.db ─────────────────
      const vecHits: Map<string, { rank: number; rowid: number; distance: number }> = new Map();

      if (queryEmbedding) {
        try {
          // CP-stm-080 C12: sqlite-vec rejects k > 4096, and the arm would silently go dark.
          // Below the limit the 3× chunk budget is unchanged.
          const budget = depth * 3 + extra; // CP-stm-099: of the page's depth (offset + limit)
          const k = Math.min(budget, VEC0_MAX_K);
          if (k < budget) {
            samsDebug.warn('session-access', 'vec0 KNN budget clamped to sqlite-vec limit', { budget, k });
          }

          // CP-stm-080 C11: always the rowid IN (SELECT …) form for a scoped KNN - sqlite-vec v0.1.9
          // applies a one-element literal rowid IN (?) after the cut (DD17). CP-stm-094 E4: the
          // own-scope subquery uses the same form.
          const vectorScope = eligible ?? `SELECT id FROM session_message_embeddings${params.session_id ? ' WHERE session_id = ?' : ''}`;
          const admitted = eligibleCutSql(samsDb, vecTable, queryResult.space,
            vectorScope, params.session_id ? [params.session_id] : []);
          if (options?.excludedSessionIds?.length) {
            admitted.sql = `SELECT id FROM session_message_embeddings WHERE id IN (${admitted.sql}) AND session_id NOT IN (SELECT value FROM json_each(?))`;
            admitted.params.push(JSON.stringify(options.excludedSessionIds));
          }
          // CP-stm-125 S2: one session's admitted chunks, when few, are read by point lookups in the KNN's own order. A
          // whole-index scope is never small, so it goes straight to the KNN without the admitted read's ~5-40 ms.
          const vecRows: VecHitRow[] = (params.session_id ? scopedNearest(samsDb, vecTable, vecColumn, admitted, queryEmbedding, k) : null)
            ?? samsDb.query<VecHitRow, any[]>(`
            SELECT rowid, distance FROM ${vecTable}
            WHERE ${vecColumn} MATCH ? AND rowid IN (${admitted.sql}) AND k = ?
            ORDER BY distance`).all(queryEmbedding, ...admitted.params, k);

          // Look up metadata for each vec hit to get session_id + message_index
          if (vecRows.length > 0) {
            const metaRows = samsDb.query<EmbeddingMetaRow, [string]>(
              `SELECT id, session_id, message_index, chunk_index, role, content_preview
               FROM session_message_embeddings
               WHERE id IN (SELECT value FROM json_each(?))`
            ).all(JSON.stringify(vecRows.map(r => r.rowid)));

            const metaMap = new Map<number, EmbeddingMetaRow>();
            for (const m of metaRows) metaMap.set(m.id, m);

            // Assign ranks. A scoped KNN already holds only eligible chunks; the overfetch arm
            // drops physical orphans (no metadata) here.
            vecRows.forEach((row, idx) => {
              const meta = metaMap.get(row.rowid);
              if (!meta) return;

              const key = `${meta.session_id}:${meta.message_index}`;
              // Keep best chunk per message
              if (!vecHits.has(key) || (idx + 1) < (vecHits.get(key)!.rank)) {
                vecHits.set(key, {
                  rank: idx + 1,
                  rowid: row.rowid,
                  distance: row.distance,
                });
              }
            });
          }
        } catch (vecErr) {
          // vec0 table may not exist yet — graceful degradation
          samsDebug.warn('session-access', 'vec_session_messages query failed', {
            error: vecErr instanceof Error ? vecErr.message : String(vecErr),
          });
        }
      }

      // ─── Step 3: RRF fusion ──────────────────────────────────────
      // Collect all unique (session_id, message_index) keys
      const allKeys = new Set<string>();
      for (const key of ftsHits.keys()) allKeys.add(key);
      for (const key of vecHits.keys()) allKeys.add(key);

      if (allKeys.size === 0) return { results: [], indexScope: readIndexScope(samsDb), ...queryLossFields(queryResult) };

      // Gather metadata for all candidate rowids. A hit without metadata never returns.
      const candidateRowids = new Set<number>();
      for (const hit of ftsHits.values()) candidateRowids.add(hit.rowid);
      for (const hit of vecHits.values()) candidateRowids.add(hit.rowid);

      // `filter` (mixed scope): the certificate is re-checked on the metadata row itself, so the
      // FTS row's session_id is never the only scope evidence for a returned hit.
      const metaRows = samsDb.query<EmbeddingMetaRow, [string]>(
        `SELECT id, session_id, message_index, chunk_index, role, content_preview
         FROM session_message_embeddings
         WHERE id IN (SELECT value FROM json_each(?))${variant === 'filter' ? `
           AND EXISTS (SELECT 1 FROM session_index_directories d
             WHERE d.session_id = session_message_embeddings.session_id AND d.directory_key IS NOT NULL)` : ''}`
      ).all(JSON.stringify(Array.from(candidateRowids)));

      const metaByKey = new Map<string, EmbeddingMetaRow>();
      for (const m of metaRows) {
        const key = `${m.session_id}:${m.message_index}`;
        // Keep the meta with the lowest chunk_index (most representative)
        if (!metaByKey.has(key) || m.chunk_index < metaByKey.get(key)!.chunk_index) {
          metaByKey.set(key, m);
        }
      }

      // Compute RRF scores per (session_id, message_index)
      const candidates: SessionFusionCandidate[] = [];

      for (const key of allKeys) {
        const ftsData = ftsHits.get(key);
        const vecData = vecHits.get(key);
        const meta = metaByKey.get(key);

        if (!meta) continue;

        // RRF score = Σ 1/(K + rank) for each source
        let rrfScore = 0;
        if (ftsData) rrfScore += 1.0 / (K + ftsData.rank);
        if (vecData) rrfScore += 1.0 / (K + vecData.rank);

        const matchType: 'keyword' | 'semantic' | 'both' =
          ftsData && vecData ? 'both' :
          ftsData ? 'keyword' :
          'semantic';

        candidates.push({
          key,
          session_id: meta.session_id,
          message_index: meta.message_index,
          role: meta.role,
          content_preview: meta.content_preview ?? '',
          fts_rank: ftsData?.rank ?? null,
          vec_rank: vecData?.rank ?? null,
          rrf_score: rrfScore,
          match_type: matchType,
          embedding_row_id: meta.id,
          fts_row_id: ftsData?.rowid ?? null,
          vec_row_id: vecData?.rowid ?? null,
        });
      }

      // Sort by RRF score descending, then by message_index descending (newer first)
      candidates.sort((a, b) => {
        if (b.rrf_score !== a.rrf_score) return b.rrf_score - a.rrf_score;
        return b.message_index - a.message_index;
      });

      // ─── Step 4: Build results ───────────────────────────────────
      // CP-stm-099 Part D (CP §7): the page's rows; each excerpt is the passage of its best FTS or vector chunk that
      // shows the query's words, read here inside the same snapshot. Ranking and order are unchanged.
      const chunkIndexOf = new Map<number, number>();
      for (const m of metaRows) chunkIndexOf.set(m.id, m.chunk_index);
      const results: SessionSearchResult[] = [];
      for (const c of candidates.slice(offset, offset + limit)) {
        const excerpt = matchedExcerpt(samsDb, params.query, [c.fts_row_id, c.vec_row_id], chunkIndexOf);
        results.push({
          session_id: c.session_id,
          message_index: c.message_index,
          role: c.role,
          content_excerpt: excerpt ? excerpt.text : c.content_preview,
          ...(excerpt?.heading !== undefined ? { excerpt_heading: excerpt.heading } : {}),
          score: c.rrf_score,
          match_type: c.match_type,
        });
      }

      return { results, indexScope: readIndexScope(samsDb), ...queryLossFields(queryResult) };
    } finally {
      if (ownSnapshot && samsDb.inTransaction) samsDb.exec('COMMIT');
    }
  } catch (err) {
    samsDebug.warn('session-access', 'session_search failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

// ─── session_search with project scoping (CP-037 C-13b) ───────

/**
 * Session search with project-aware database routing.
 * Routes search to the correct sams.db based on resolved project.
 *
 * - current scope: searches local sams.db
 * - single scope: opens target project's sams.db (FTS5-only, no semantic)
 * - all scope: fans out across all federated project sams.db files
 *
 * @param sessionDb - Read-only OpenCode session database
 * @param localSamsDb - Current project's SAMS database
 * @param embeddingProvider - Embedding provider for semantic search
 * @param params - Search parameters
 * @param resolved - Resolved project filter
 * @param federationDb - Federation database for cross-project fan-out
 */
export async function sessionSearchWithProject(
  sessionDb: Database,
  localSamsDb: Database,
  embeddingProvider: EmbeddingProvider | null,
  params: SessionSearchParams,
  resolved: ResolvedProject,
  federationDb: Database | null,
  config?: SamsConfig, // CP-050 (1e): session_search_max_results authority
): Promise<SessionSearchResult[] | SessionSearchPartialResult | SessionSearchFanOutResult> {
  if ('error' in resolved) {
    throw new Error(resolved.error);
  }

  if (resolved.scope === 'all') {
    return sessionSearchFanOut(sessionDb, localSamsDb, embeddingProvider, params, federationDb, config);
  }

  if (resolved.scope === 'current') {
    // CP-stm-094 E4: the local admitted-own set; the wrapper only while classification is pending.
    const local = await sessionSearchDetailed(sessionDb, localSamsDb, embeddingProvider, params, config);
    return local.indexScope || local.meaning_skipped || local.semantic_unavailable
      ? { results: local.results, ...(local.indexScope ? { index_scope: local.indexScope } : {}),
        ...queryLossFields({ ...local, vector: null, space: null }) } : local.results;
  }

  // single scope — open target project's sams.db (read-only, FTS5-only)
  admitDatabaseFrom(federationDb, resolved.samsDbPath);
  admitRemoteDatabase(resolved.samsDbPath);
  if (!existsSync(resolved.samsDbPath)) {
    samsDebug.warn('session-access', `Target sams.db not found at ${resolved.samsDbPath}`);
    throw new Error(`Target sams.db not found: ${resolved.projectName}`);
  }

  try {
    const targetSamsDb = new Database(resolved.samsDbPath, { readonly: true });
    try {
      targetSamsDb.exec('PRAGMA busy_timeout = 2000');
      // Bun's native open is lazy: a corrupt SQLite header may otherwise fail only inside
      // a deliberately nonfatal search-arm catch and masquerade as a successful empty scope.
      targetSamsDb.query('PRAGMA schema_version').get();
      // No embedding provider for remote projects (FTS5-only, like cross-project state search).
      // CP-050: pass config so the result limit honors the local sams.json (local-UX concern).
      // CP-stm-094 E4: the target's own admitted set (missing/incompatible catalog is an error).
      const target = await sessionSearchDetailed(sessionDb, targetSamsDb, null, params, config);
      // Annotate with project_name for consistency (audit fix: Opus M-3)
      const annotated = target.results.map(r => ({ ...r, project_name: resolved.projectName }));
      return target.indexScope ? { results: annotated, index_scope: target.indexScope } : annotated;
    } finally {
      targetSamsDb.close();
    }
  } catch (err) {
    samsDebug.warn('session-access', `Failed to search target sams.db at ${resolved.samsDbPath}`, {
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * Fan out session search across all federated project databases.
 * Local results use full hybrid search; remote results are FTS5-only
 * with a 0.75 score multiplier (matching cross-project state search pattern).
 */
export interface SessionSearchFanOutResult {
  meaning_skipped?: MeaningSkipped;
  semantic_unavailable?: SemanticUnavailableInfo;
  results: SessionSearchResult[];
  partial_failures: Array<{ project: string; error: string }>;
  /** CP-stm-094 E4: one item per target whose classification pass is still pending. */
  index_scope?: Array<{ project: string } & SessionIndexScope>;
}

/** CP-stm-094 E4: a current/named search while that target's classification pass is pending. */
export interface SessionSearchPartialResult {
  meaning_skipped?: MeaningSkipped;
  semantic_unavailable?: SemanticUnavailableInfo;
  results: SessionSearchResult[];
  index_scope?: SessionIndexScope;
}

async function sessionSearchFanOut(
  sessionDb: Database,
  localSamsDb: Database,
  embeddingProvider: EmbeddingProvider | null,
  params: SessionSearchParams,
  federationDb: Database | null,
  config?: SamsConfig, // CP-050 (1e): session_search_max_results authority
): Promise<SessionSearchFanOutResult> {
  // CP-stm-099 Part D (CP §3.5): every home returns its prefix of depth offset + limit at offset 0; the merged order
  // is sliced, never a per-home offset.
  const pageLimit = params.limit ?? config?.session_search_max_results ?? SESSION_SEARCH_MAX_RESULTS;
  const pageOffset = sessionSearchOffset(params);
  const prefix: SessionSearchParams = { ...params, offset: 0, limit: pageOffset + pageLimit };
  // Search local project with full hybrid (CP-stm-094 E4: its own admitted set)
  const local = await sessionSearchDetailed(sessionDb, localSamsDb, embeddingProvider, prefix, config);
  const localResults = local.results;
  const indexScope: Array<{ project: string } & SessionIndexScope> = [];

  const partial_failures: SessionSearchFanOutResult['partial_failures'] = [];
  if (!federationDb) return { results: localResults.slice(pageOffset, pageOffset + pageLimit),
    partial_failures: [{ project: '*', error: 'Federation unavailable; only this project was searched' }],
    ...queryLossFields({ ...local, vector: null, space: null }),
    ...(local.indexScope ? { index_scope: [{ project: '', ...local.indexScope }] } : {}) };

  // Get current project UUID to exclude from fan-out
  let currentUuid: string | undefined;
  try {
    currentUuid = localSamsDb.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?'
    ).get('project_uuid')?.value;
  } catch { /* ignore */ }

  // Get all active federated projects (include name for result annotation)
  const projects = federationDb.prepare(
    'SELECT id, name, path, db_relative FROM projects WHERE active = 1'
  ).all() as Array<{ id: string; name: string; path: string; db_relative: string }>;

  // Get local project name for annotation
  let localProjectName = '';
  try {
    localProjectName = localSamsDb.query<{ value: string }, [string]>(
      'SELECT value FROM project_meta WHERE key = ?'
    ).get('project_name')?.value ?? '';
  } catch { /* ignore */ }

  const allResults = [...localResults.map(r => ({ ...r, project_name: localProjectName }))];
  if (local.indexScope) indexScope.push({ project: localProjectName, ...local.indexScope });

  for (const project of projects) {
    if (project.id === currentUuid) continue;

    const dbPath = join(project.path, project.db_relative);
    try {
      admitDatabaseFrom(federationDb, dbPath);
      admitRemoteDatabase(dbPath);
    } catch (err) {
      partial_failures.push({ project: project.name, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    if (!existsSync(dbPath)) {
      partial_failures.push({ project: project.name, error: `Project database not found: ${dbPath}` });
      continue;
    }
    try {
      const remoteDb = new Database(dbPath, { readonly: true });
      try {
        remoteDb.exec('PRAGMA busy_timeout = 2000');
        remoteDb.query('PRAGMA schema_version').get();
        // FTS5-only for remote projects (no semantic). H-02 fix (CP-050 audit): pass config
        // so each remote honors session_search_max_results > 20 — otherwise the per-remote
        // search truncated at the constant (20) before the final merge could recover them.
        const remote = await sessionSearchDetailed(sessionDb, remoteDb, null, prefix, config);
        const remoteResults = remote.results;
        if (remote.indexScope) indexScope.push({ project: project.name, ...remote.indexScope });
        // Apply cross-project score multiplier (0.75) + annotate with project name
        allResults.push(...remoteResults.map(r => ({ ...r, score: r.score * 0.75, project_name: project.name })));
      } finally {
        remoteDb.close();
      }
    } catch (err) {
      partial_failures.push({ project: project.name, error: err instanceof Error ? err.message : String(err) });
      // Skip projects with DB errors — graceful degradation with logging
      samsDebug.warn('session-access', `sessionSearchFanOut skipped project ${project.name}`, {
        dbPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Re-sort by score descending, then by recency
  allResults.sort((a, b) => b.score - a.score);

  // Trim to the config-resolved limit. Per-project remote searches above now also receive
  // `config` (H-02 fix), so each remote honors the configured cap before this final merge.
  return {
    results: allResults.slice(pageOffset, pageOffset + pageLimit),
    partial_failures,
    ...queryLossFields({ ...local, vector: null, space: null }),
    ...(indexScope.length > 0 ? { index_scope: indexScope } : {}),
  };
}

// ─── session_info ──────────────────────────────────────────────

/**
 * Get session metadata and statistics (§5.8 session_info).
 * Queries OpenCode's session + message + todo tables.
 * CP-037: Enriched with project metadata from federation DB.
 *
 * @param sessionDb - Read-only OpenCode session database connection
 * @param params - Session ID to look up
 * @param federationDb - Federation database for project metadata resolution
 * @returns Session metadata or null if not found
 */
export function sessionInfo(
  sessionDb: Database,
  params: SessionInfoParams,
  federationDb?: Database | null,
): SessionInfoResult | null {
  try {
    // Get session record — include parent_id and project_id (CP-037 C-14b)
    const session = sessionDb.query<{
      id: string;
      title: string | null;
      parent_id: string | null;
      project_id: string;
      directory: string | null;
      time_created: number | null;
    }, [string]>(
      `SELECT id, title, parent_id, project_id, directory, time_created FROM session WHERE id = ?`
    ).get(params.session_id);

    if (!session) return null;

    // CP-037: Resolve project metadata from federation DB
    let projectName = '';
    let projectPath = '';
    let samsProjectUuid = '';
    const opencodeProjectId = session.project_id;

    // CP-stm-094 E4 / ISC 3361: metadata comes from the session's OWN directory and the same
    // recorded-tenure evidence as admission - never repository id -> parent, never the current
    // reuser of a path for a proved older session. Unknown/ambiguous history stays unknown.
    projectPath = session.directory ?? '';
    if (federationDb) {
      const label = new ProjectLabeler(federationDb).label(session.directory, session.time_created);
      if (label) {
        projectName = label.name;
        samsProjectUuid = label.uuid;
      }
    }

    // Get message count and date range
    const stats = sessionDb.query<{
      msg_count: number;
      first_ts: number | null;
      last_ts: number | null;
    }, [string]>(`
      SELECT
        COUNT(*) AS msg_count,
        MIN(time_created) AS first_ts,
        MAX(time_created) AS last_ts
      FROM message
      WHERE session_id = ?
    `).get(params.session_id);

    // Get distinct agent names
    const agentRows = sessionDb.query<{ agent: string }, [string]>(`
      SELECT DISTINCT json_extract(data, '$.agent') AS agent
      FROM message
      WHERE session_id = ?
        AND json_extract(data, '$.agent') IS NOT NULL
        AND json_extract(data, '$.agent') != ''
    `).all(params.session_id);

    // Check for todos
    const todoRow = sessionDb.query<{ has_todos: number }, [string]>(`
      SELECT COUNT(*) > 0 AS has_todos
      FROM todo
      WHERE session_id = ?
    `).get(params.session_id);

    const messageCount = stats?.msg_count ?? 0;
    const firstDate = stats?.first_ts
      ? new Date(stats.first_ts).toISOString()
      : '';
    const lastDate = stats?.last_ts
      ? new Date(stats.last_ts).toISOString()
      : '';

    return {
      session_id: session.id,
      title: session.title ?? '',
      message_count: messageCount,
      date_range: { first: firstDate, last: lastDate },
      agents_used: agentRows.map(a => a.agent),
      has_todos: todoRow?.has_todos === 1,
      project_name: projectName,
      project_path: projectPath,
      sams_project_uuid: samsProjectUuid,
      opencode_project_id: opencodeProjectId,
      origin: session.parent_id ? 'delegated' : 'direct',
      parent_id: session.parent_id ?? undefined,
    };
  } catch (err) {
    samsDebug.warn('session-access', 'session_info failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
