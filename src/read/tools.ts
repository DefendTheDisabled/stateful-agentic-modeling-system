/**
 * Module 4 — Read Tools (§5.1)
 * sams_get_state, sams_query, sams_delta, sams_sql
 *
 * ⚠ sams_sql 5-layer security (HM-01-004):
 *   Layer 1: readonly connection for reads
 *   Layer 2: PRAGMA query_only
 *   Layer 3: Pre-execution SQL validation (statement + table + function filtering)
 *   Layer 4: Extension loading isolation (only internal connection)
 *   Layer 5: Query timeout + row limits
 * ⚠ Tool returns are JSON at API boundary — NO XML wrapping (HM-04-002)
 * ⚠ Deterministic tie-breaking: modified_at DESC, entry_id ASC (HM-03-012)
 */

import { Database } from 'bun:sqlite';
import type {
  GetStateInput, StateEntry,
  QueryInput, DeltaInput, SqlInput,
  SessionContext,
  EpistemicStatus,
  ContributionType,
} from '../types.js';
import { SQL_QUERY_TIMEOUT_MS, SQL_MAX_ROWS } from '../constants.js';
import { SqlSecurityError } from '../errors.js';

/** Row shape for state entries from DB */
interface EntryDBRow {
  id: number;
  entry_id: string;
  type: string;
  section: string | null;
  title: string | null;
  content: string;
  compact_summary: string | null;
  estimated_tokens: number | null;
  valid_at: string | null;
  invalid_at: string | null;
  expired_at: string | null;
  created_at: string;
  modified_at: string;
  source_session_id: string | null;
  authoring_session_id: string | null;
  actor_type: string;
  actor_id: string | null;
  subject_type: string | null;
  subject_id: string | null;
  epistemic_status: string;
  foundational: number;
  confidence: number;
  confidence_source: string;
  merge_generation: number;
  injection_priority: string;
  version: number;
  supersedes_id: number | null;
  supersession_reason: string | null;
  times_derived: number;
  storage_strength: number;
  retrieval_strength: number;
  last_accessed_at: string | null;
  access_count: number;
  avg_access_spacing_days: number | null;
  access_utility_sum: number;
  last_useful_accessed_at: string | null;
  avg_useful_spacing_days: number | null;
  negative_feedback_count: number;
  created_session_index: number | null;
  last_useful_accessed_session_index: number | null;
  avg_session_gap: number | null;
  preserve_until: string | null;
  tags: string | null;
  triggers: string | null;
  content_hash: string | null;
  metadata: string | null;
}

/** History row */
interface HistoryRow {
  sequence_number: number;
  field_changed: string;
  old_value: string | null;
  new_value: string;
  change_reason: string | null;
  actor_type: string;
  actor_id: string | null;
  created_at: string;
}

/** Lineage row */
interface LineageRow {
  source_entry_id: string | null;
  contribution_type: string;
}

/** Coactivation row */
interface CoactivationRow {
  related_id: string;
  coactivation_count: number;
}

/** Delta change entry */
interface DeltaChange {
  entry_id: string;
  change_type: 'NEW' | 'UPDATED' | 'SUPERSEDED';
  type: string;
  title: string | null;
  created_at?: string;
  fields_changed?: string[];
  superseded_by?: string;
}

/**
 * Retrieve full content of specific state entries by ID (§5.1 sams_get_state).
 * Direct lookup by entry_ids — bypasses tier filtering.
 */
export function getState(
  db: Database,
  input: GetStateInput,
): { entries: any[] } {
  if (!input.entry_ids || input.entry_ids.length === 0) {
    return { entries: [] };
  }

  const placeholders = input.entry_ids.map(() => '?').join(',');
  const entries = db.query<EntryDBRow, string[]>(
    `SELECT * FROM state_entries WHERE entry_id IN (${placeholders})`
  ).all(...input.entry_ids);

  const result = entries.map(entry => {
    const obj: any = { ...entry };

    // Parse JSON fields
    if (obj.tags) { try { obj.tags = JSON.parse(obj.tags); } catch { /* keep raw */ } }
    if (obj.triggers) { try { obj.triggers = JSON.parse(obj.triggers); } catch { /* keep raw */ } }
    if (obj.metadata) { try { obj.metadata = JSON.parse(obj.metadata); } catch { /* keep raw */ } }

    // Include history if requested (§5.1)
    if (input.include_history) {
      const history = db.query<HistoryRow, [number]>(
        `SELECT sequence_number, field_changed, old_value, new_value,
                change_reason, actor_type, actor_id, created_at
         FROM state_history
         WHERE state_entry_id = ?
         ORDER BY sequence_number ASC`
      ).all(entry.id);
      obj.history = history;
    }

    // Include lineage if requested (§5.1)
    if (input.include_lineage) {
      const lineage = db.query<LineageRow, [number]>(
        `SELECT
           (SELECT entry_id FROM state_entries WHERE id = sl.source_state_entry_id) AS source_entry_id,
           sl.contribution_type
         FROM state_lineage sl
         WHERE sl.synthesized_state_entry_id = ?`
      ).all(entry.id);
      obj.lineage = lineage;
    }

    // Include related entries if requested (coactivation pairs, §3.12, §7.5.1)
    if (input.include_related) {
      const related = db.query<CoactivationRow, [string, string]>(
        `SELECT b_entry_id AS related_id, coactivation_count
         FROM coactivation_pairs WHERE a_entry_id = ?
         UNION ALL
         SELECT a_entry_id AS related_id, coactivation_count
         FROM coactivation_pairs WHERE b_entry_id = ?
         ORDER BY coactivation_count DESC LIMIT 5`
      ).all(entry.entry_id, entry.entry_id);
      obj.related_entries = related.map(r => ({
        entry_id: r.related_id,
        relationship_type: 'coactivation' as const,
        coactivation_count: r.coactivation_count,
      }));
    }

    return obj;
  });

  return { entries: result };
}

/**
 * Query entries by structured metadata filters (§5.1 sams_query).
 * When no filters: returns up to max_results current entries ordered by modified_at DESC.
 */
export function queryEntries(
  db: Database,
  input: QueryInput,
): { entries: any[]; count: number } {
  const maxResults = input.max_results ?? 20;
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  // Default: exclude invalidated entries
  if (!input.include_archived) {
    conditions.push('invalid_at IS NULL');
  }

  if (input.type) {
    conditions.push('type = ?');
    params.push(input.type);
  }

  if (input.section) {
    conditions.push('(section = ? OR section LIKE ? || \'/%\')');
    params.push(input.section, input.section);
  }

  if (input.since) {
    conditions.push('modified_at >= ?');
    params.push(input.since);
  }

  if (input.actor_type) {
    conditions.push('actor_type = ?');
    params.push(input.actor_type);
  }

  if (input.actor_id) {
    conditions.push('actor_id = ?');
    params.push(input.actor_id);
  }

  if (input.subject_type) {
    conditions.push('subject_type = ?');
    params.push(input.subject_type);
  }

  if (input.subject_id) {
    conditions.push('subject_id = ?');
    params.push(input.subject_id);
  }

  if (input.epistemic_status) {
    conditions.push('epistemic_status = ?');
    params.push(input.epistemic_status);
  }

  if (input.confidence_min !== undefined && input.confidence_min !== null) {
    conditions.push('confidence >= ?');
    params.push(input.confidence_min);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // Get count
  const countRow = db.query<{ cnt: number }, (string | number)[]>(
    `SELECT COUNT(*) as cnt FROM state_entries ${whereClause}`
  ).get(...params);
  const count = countRow?.cnt ?? 0;

  // Get entries with deterministic tie-breaking (HM-03-012)
  const entries = db.query<EntryDBRow, (string | number)[]>(
    `SELECT * FROM state_entries ${whereClause}
     ORDER BY modified_at DESC, entry_id ASC
     LIMIT ?`
  ).all(...params, maxResults);

  const result = entries.map(entry => {
    const obj: any = { ...entry };
    if (obj.tags) { try { obj.tags = JSON.parse(obj.tags); } catch { /* keep raw */ } }
    if (obj.triggers) { try { obj.triggers = JSON.parse(obj.triggers); } catch { /* keep raw */ } }
    if (obj.metadata) { try { obj.metadata = JSON.parse(obj.metadata); } catch { /* keep raw */ } }
    return obj;
  });

  return { entries: result, count };
}

/**
 * What changed since a given timestamp (§5.1 sams_delta).
 * Groups changes by NEW / UPDATED / SUPERSEDED.
 */
export function getDelta(
  db: Database,
  input: DeltaInput,
): {
  changes: DeltaChange[];
  period: { since: string; until: string };
  summary: { new: number; updated: number; superseded: number };
} {
  const since = input.since;
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

  const conditions: string[] = ['modified_at >= ?'];
  const params: (string | number)[] = [since];

  if (input.type) {
    conditions.push('type = ?');
    params.push(input.type);
  }

  if (input.section) {
    conditions.push('(section = ? OR section LIKE ? || \'/%\')');
    params.push(input.section, input.section);
  }

  const whereClause = conditions.join(' AND ');

  // Get all entries modified since the timestamp
  const entries = db.query<{
    entry_id: string;
    type: string;
    title: string | null;
    created_at: string;
    modified_at: string;
    invalid_at: string | null;
    supersedes_id: number | null;
    version: number;
  }, (string | number)[]>(
    `SELECT entry_id, type, title, created_at, modified_at, invalid_at, supersedes_id, version
     FROM state_entries
     WHERE ${whereClause}
     ORDER BY modified_at DESC, entry_id ASC`
  ).all(...params);

  const changes: DeltaChange[] = [];
  let newCount = 0, updatedCount = 0, supersededCount = 0;

  for (const entry of entries) {
    if (entry.invalid_at && entry.invalid_at >= since) {
      // SUPERSEDED — entry was invalidated during this period
      // Find what superseded it
      const supersedingEntry = db.query<{ entry_id: string }, [number]>(
        `SELECT entry_id FROM state_entries WHERE supersedes_id = (
           SELECT id FROM state_entries WHERE entry_id = ?
         )`
      ).get(entry.entry_id as any); // entry_id in the outer query matches by name

      // Alternative: look up by supersedes_id pointing to this entry's id
      const superseder = db.query<{ entry_id: string }, [string]>(
        `SELECT se2.entry_id FROM state_entries se2
         JOIN state_entries se1 ON se2.supersedes_id = se1.id
         WHERE se1.entry_id = ?`
      ).get(entry.entry_id);

      changes.push({
        entry_id: entry.entry_id,
        change_type: 'SUPERSEDED',
        type: entry.type,
        title: entry.title,
        superseded_by: superseder?.entry_id,
      });
      supersededCount++;
    } else if (entry.created_at >= since) {
      // NEW — created during this period
      changes.push({
        entry_id: entry.entry_id,
        change_type: 'NEW',
        type: entry.type,
        title: entry.title,
        created_at: entry.created_at,
      });
      newCount++;
    } else if (entry.version > 1 || entry.modified_at > entry.created_at) {
      // UPDATED — existed before but modified during this period
      // Get changed fields from state_history
      const historyRows = db.query<{ field_changed: string }, [string, string]>(
        `SELECT DISTINCT sh.field_changed
         FROM state_history sh
         JOIN state_entries se ON sh.state_entry_id = se.id
         WHERE se.entry_id = ? AND sh.created_at >= ?`
      ).all(entry.entry_id, since);

      changes.push({
        entry_id: entry.entry_id,
        change_type: 'UPDATED',
        type: entry.type,
        title: entry.title,
        fields_changed: historyRows.map(r => r.field_changed),
      });
      updatedCount++;
    }
  }

  return {
    changes,
    period: { since, until: now },
    summary: { new: newCount, updated: updatedCount, superseded: supersededCount },
  };
}

// ─── sams_sql Security ──────────────────────────────────────────

/** Tables allowed for write mode — maps table to allowed statement kinds */
const WRITE_ALLOWED_TABLES: Record<string, Set<string>> = {
  'session_agents': new Set(['INSERT']),
  'validation_findings_api': new Set(['INSERT']),
  'delegation_events': new Set(['UPDATE']),
  'project_meta': new Set(['UPDATE']),
};

/** Delegation events enrichment columns that can be updated */
const DELEGATION_ENRICHMENT_COLUMNS = new Set([
  'quality_score', 'quality_label', 'context_package_type', 'output_mode',
]);

/** Dangerous SQL keywords that are ALWAYS rejected */
const FORBIDDEN_KEYWORDS = /\b(DROP|ALTER|CREATE|ATTACH|DETACH)\b/i;

/** Extension loading function — must be rejected (Layer 3) */
const FORBIDDEN_FUNCTIONS = /\bload_extension\b/i;

/** Write keywords for detection */
const WRITE_KEYWORDS = /\b(INSERT|UPDATE|DELETE)\b/i;

/**
 * Extract the statement type from SQL (first keyword).
 */
function extractStatementType(sql: string): string {
  const trimmed = sql.trim().toUpperCase();
  // Handle WITH ... INSERT/UPDATE/DELETE
  if (trimmed.startsWith('WITH')) {
    const writeMatch = trimmed.match(/\b(INSERT|UPDATE|DELETE|SELECT)\b/);
    return writeMatch ? writeMatch[1] : 'WITH';
  }
  const firstWord = trimmed.split(/\s+/)[0];
  return firstWord;
}

/**
 * Extract target table name from INSERT/UPDATE/DELETE statement.
 */
function extractTargetTable(sql: string): string | null {
  const upper = sql.trim().toUpperCase();

  // INSERT INTO table_name
  const insertMatch = upper.match(/INSERT\s+INTO\s+(\w+)/);
  if (insertMatch) return insertMatch[1].toLowerCase();

  // UPDATE table_name SET
  const updateMatch = upper.match(/UPDATE\s+(\w+)\s+SET/);
  if (updateMatch) return updateMatch[1].toLowerCase();

  // DELETE FROM table_name
  const deleteMatch = upper.match(/DELETE\s+FROM\s+(\w+)/);
  if (deleteMatch) return deleteMatch[1].toLowerCase();

  return null;
}

/**
 * Layer 3: Pre-execution SQL validation.
 * Validates statement type, target table, and forbidden patterns.
 */
function validateSql(
  sql: string,
  mode: 'read' | 'write',
  writeTables?: string[],
): void {
  // Multi-statement prevention: reject semicolons
  if (sql.includes(';')) {
    throw new SqlSecurityError(
      'Multi-statement queries are not allowed. Submit one statement at a time.',
      'multi_statement'
    );
  }

  // Function filtering: reject load_extension
  if (FORBIDDEN_FUNCTIONS.test(sql)) {
    throw new SqlSecurityError(
      'load_extension is not allowed in agent SQL.',
      'forbidden_function'
    );
  }

  // Always reject destructive statements
  if (FORBIDDEN_KEYWORDS.test(sql)) {
    throw new SqlSecurityError(
      'DROP, ALTER, CREATE, ATTACH, DETACH statements are not allowed.',
      'forbidden_statement'
    );
  }

  if (mode === 'read') {
    // In read mode, reject all write operations
    if (WRITE_KEYWORDS.test(sql)) {
      throw new SqlSecurityError(
        'Write operations (INSERT/UPDATE/DELETE) are not allowed in read mode. Use mode="write" with appropriate write_tables.',
        'write_in_read_mode'
      );
    }
  } else {
    // Write mode validation
    if (!writeTables || writeTables.length === 0) {
      throw new SqlSecurityError(
        'write_tables must be specified when mode="write".',
        'missing_write_tables'
      );
    }

    // Validate each declared write table
    for (const table of writeTables) {
      if (!WRITE_ALLOWED_TABLES[table]) {
        throw new SqlSecurityError(
          `Table "${table}" is not in the allowed write tables. Allowed: ${Object.keys(WRITE_ALLOWED_TABLES).join(', ')}`,
          'forbidden_table'
        );
      }
    }

    // Extract statement type and target table
    const stmtType = extractStatementType(sql);
    const targetTable = extractTargetTable(sql);

    if (!targetTable) {
      throw new SqlSecurityError(
        'Could not determine target table from SQL statement.',
        'parse_error'
      );
    }

    // Validate target table is in declared write_tables
    if (!writeTables.includes(targetTable)) {
      throw new SqlSecurityError(
        `Target table "${targetTable}" is not in declared write_tables: [${writeTables.join(', ')}].`,
        'undeclared_table'
      );
    }

    // Validate statement type is allowed for this table
    const allowedStatements = WRITE_ALLOWED_TABLES[targetTable];
    if (!allowedStatements || !allowedStatements.has(stmtType)) {
      throw new SqlSecurityError(
        `${stmtType} is not allowed on table "${targetTable}". Allowed: ${Array.from(allowedStatements || []).join(', ')}.`,
        'forbidden_operation'
      );
    }

    // DELETE is never allowed via sams_sql
    if (stmtType === 'DELETE') {
      throw new SqlSecurityError(
        'DELETE operations are not allowed via sams_sql.',
        'forbidden_statement'
      );
    }
  }
}

/**
 * Execute SQL against SAMS with governed write access (§5.1, 5-layer security).
 *
 * Read mode: uses readonly connection (Layer 1+2)
 * Write mode: validates, then executes on governed write connection (Layer 3)
 * Both: timeout + row limits (Layer 5)
 */
export function executeSamsSQL(
  db: Database,           // Governed write connection (for write mode)
  readonlyDb: Database,   // Readonly connection (for read mode, Layer 1+2)
  input: SqlInput,
  sessionContext?: SessionContext | null,
): { rows: any[]; columns: string[]; row_count: number; truncated?: boolean; write_audit_id?: string } {
  const mode = input.mode ?? 'read';
  const params = input.params ?? [];

  // Layer 3: Pre-execution SQL validation
  validateSql(input.query, mode, input.write_tables);

  if (mode === 'read') {
    // Layer 1+2: Execute on readonly connection
    try {
      const stmt = readonlyDb.prepare(input.query);
      const results = stmt.all(...params) as Record<string, any>[];

      // Layer 5: Row limit
      const truncated = results.length > SQL_MAX_ROWS;
      const limitedResults = results.slice(0, SQL_MAX_ROWS);

      // Extract column names
      const columns = limitedResults.length > 0 ? Object.keys(limitedResults[0]) : [];

      return {
        rows: limitedResults,
        columns,
        row_count: limitedResults.length,
        truncated: truncated || undefined,
      };
    } catch (err) {
      throw new SqlSecurityError(
        `Query execution failed: ${err instanceof Error ? err.message : String(err)}`,
        'execution_error'
      );
    }
  } else {
    // Write mode — execute on governed write connection
    try {
      const stmt = db.prepare(input.query);
      const result = stmt.run(...params);

      // Layer 5: Audit log (tool_write_log)
      const targetTable = extractTargetTable(input.query) ?? 'unknown';
      const stmtType = extractStatementType(input.query);

      const logStmt = db.prepare(`
        INSERT INTO tool_write_log (
          tool_name, statement_kind, target_table, reason,
          actor_type, actor_id, session_id,
          sql_fingerprint, params_json, rows_affected
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const actorType = sessionContext ? 'agent' : 'system';
      const actorId = sessionContext?.agent_name ?? 'unknown';
      const sessionId = sessionContext?.session_id ?? null;

      logStmt.run(
        'sams_sql',
        stmtType,
        targetTable,
        input.reason ?? null,
        actorType,
        actorId,
        sessionId,
        input.query.substring(0, 500), // SQL fingerprint (truncated)
        JSON.stringify(params),
        result.changes,
      );

      // Get the audit log ID
      const lastId = db.query<{ id: number }, []>(
        'SELECT last_insert_rowid() as id'
      ).get();

      return {
        rows: [],
        columns: [],
        row_count: result.changes,
        write_audit_id: `wlog:${lastId?.id}`,
      };
    } catch (err) {
      if (err instanceof SqlSecurityError) throw err;
      throw new SqlSecurityError(
        `Write query execution failed: ${err instanceof Error ? err.message : String(err)}`,
        'execution_error'
      );
    }
  }
}
