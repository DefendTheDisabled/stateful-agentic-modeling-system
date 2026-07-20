/**
 * Module 4 — Read Tools (§5.1)
 * sams_get_state, sams_sql
 *
 * CP-012: sams_query and sams_delta removed. Query functionality absorbed
 * into sams_search (query-optional mode). Delta functionality available
 * via sams_sql with change-tracking SQL patterns.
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
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  GetStateInput, StateEntry,
  SqlInput,
  MaintenanceSqlInput,
  SessionContext,
  EpistemicStatus,
  ContributionType,
  MigrationManifestV1,
} from '../types.js';
import {
  SQL_QUERY_TIMEOUT_MS,
  SQL_MAX_ROWS,
  STATE_ENTRIES_MAINTENANCE_SAFE_COLUMNS,
  MAINTENANCE_HARD_FLOOR_TABLES,
  MAX_MAINTENANCE_ROWS,
} from '../constants.js';
import { SqlSecurityError } from '../errors.js';
import { samsDebug } from '../core/debug.js';
import {
  MIGRATION_MANIFEST_MAX_UTF8_BYTES,
  parseCanonicalMigrationManifestV1Json,
} from '../write/migration-source.js';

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
  executor_session_id: string | null;
  director_session_id: string | null;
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
  twu: number;
  twem: number;
  last_twu_session_index: number | null;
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

/**
 * Resolve a name-prefixed entry ID to UUID-prefixed if needed (CP-028.07).
 * Agents use human-readable names (e.g., "state-model:42") but after UUID migration
 * the actual entry_id is "{uuid}:42". This function resolves transparently.
 * Returns the resolved IDs (may be unchanged if already UUID or pre-migration).
 */
export function resolveEntryIds(db: Database, entryIds: string[]): string[] {
  return entryIds.map(eid => {
    // Quick check: does the entry exist as-is?
    const direct = db.query<{ entry_id: string }, [string]>(
      'SELECT entry_id FROM state_entries WHERE entry_id = ? LIMIT 1'
    ).get(eid);
    if (direct) return eid;

    // Not found — try name-to-UUID resolution
    const parts = eid.split(':');
    if (parts.length !== 2) return eid; // Can't parse, return as-is

    const prefix = parts[0];
    const seq = parts[1];

    // Check if prefix looks like a UUID (skip resolution for UUIDs)
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(prefix)) {
      return eid; // Already UUID-prefixed, just not found
    }

    // Prefix might be a project name — resolve UUID via project_meta.project_uuid
    // where project_meta.project_name or project_meta.project_id matches the prefix
    const uuidRow = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'project_uuid'`
    ).get();
    if (uuidRow) {
      const resolvedId = `${uuidRow.value}:${seq}`;
      const check = db.query<{ entry_id: string }, [string]>(
        'SELECT entry_id FROM state_entries WHERE entry_id = ? LIMIT 1'
      ).get(resolvedId);
      if (check) return resolvedId;
    }

    return eid; // Could not resolve — return original
  });
}

/**
 * Retrieve full content of specific state entries by ID (§5.1 sams_get_state).
 * Direct lookup by entry_ids — bypasses tier filtering.
 * Supports both name-prefixed and UUID-prefixed entry IDs (CP-028.07).
 * CP-029.04: When federationDb is provided, resolves cross-project entry IDs
 * by parsing the project prefix and querying remote sams.db files.
 */
export function getState(
  db: Database,
  input: GetStateInput,
  federationDb?: Database | null,
): { entries: any[] } {
  if (!input.entry_ids || input.entry_ids.length === 0) {
    return { entries: [] };
  }

  // CP-029.04: Partition entries into local and remote groups
  const localIds: string[] = [];
  const remoteGroups = new Map<string, string[]>(); // projectPrefix → entry_ids

  // Determine local project UUID for comparison
  const localUuidRow = db.query<{ value: string }, []>(
    `SELECT value FROM project_meta WHERE key = 'project_uuid'`
  ).get();
  const localNameRow = db.query<{ value: string }, []>(
    `SELECT value FROM project_meta WHERE key = 'project_id'`
  ).get();
  const localUuid = localUuidRow?.value;
  const localName = localNameRow?.value;

  for (const eid of input.entry_ids) {
    const parts = eid.split(':');
    if (parts.length !== 2) {
      localIds.push(eid); // Can't parse, try local
      continue;
    }
    const prefix = parts[0];
    // Check if prefix matches local project (by UUID or name)
    if (prefix === localUuid || prefix === localName) {
      localIds.push(eid);
    } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(prefix)) {
      // UUID prefix that doesn't match local — check if entry exists locally first
      const check = db.query<{ entry_id: string }, [string]>(
        'SELECT entry_id FROM state_entries WHERE entry_id = ? LIMIT 1'
      ).get(eid);
      if (check) {
        localIds.push(eid);
      } else if (federationDb) {
        const group = remoteGroups.get(prefix) ?? [];
        group.push(eid);
        remoteGroups.set(prefix, group);
      } else {
        localIds.push(eid); // No federation, try local anyway
      }
    } else {
      // Name prefix — try local first (might be resolved by resolveEntryIds)
      const check = db.query<{ entry_id: string }, [string]>(
        'SELECT entry_id FROM state_entries WHERE entry_id = ? LIMIT 1'
      ).get(eid);
      if (check) {
        localIds.push(eid);
      } else if (federationDb) {
        // Try name-based resolution
        const group = remoteGroups.get(prefix) ?? [];
        group.push(eid);
        remoteGroups.set(prefix, group);
      } else {
        localIds.push(eid);
      }
    }
  }

  const allEntries: any[] = [];

  // ── Local entries ──
  if (localIds.length > 0) {
    const resolvedIds = resolveEntryIds(db, localIds);
    const placeholders = resolvedIds.map(() => '?').join(',');
    const entries = db.query<EntryDBRow, string[]>(
      `SELECT * FROM state_entries WHERE entry_id IN (${placeholders})`
    ).all(...resolvedIds);

    for (const entry of entries) {
      const obj = processEntryRow(db, entry, input);
      // Determine project_id for local entries
      obj.project_id = localName ?? localUuid ?? 'local';
      allEntries.push(obj);
    }
  }

  // ── Remote entries (CP-029.04) ──
  if (federationDb && remoteGroups.size > 0) {
    for (const [prefix, entryIds] of remoteGroups) {
      try {
        // Resolve project by prefix (UUID or name) from federation.db
        const projectRow = federationDb.query<{ id: string; path: string; name: string; db_relative: string }, [string, string]>(
          'SELECT id, path, name, db_relative FROM projects WHERE (id = ? OR name = ?) AND active = 1'
        ).get(prefix, prefix);

        if (!projectRow) {
          for (const eid of entryIds) {
            allEntries.push({ entry_id: eid, error: `Project not found in federation: ${prefix}` });
          }
          continue;
        }

        const dbPath = join(projectRow.path, projectRow.db_relative);
        if (!existsSync(dbPath)) {
          for (const eid of entryIds) {
            allEntries.push({ entry_id: eid, error: `Project database not found: ${projectRow.name}` });
          }
          continue;
        }

        const remoteDb = new Database(dbPath, { readonly: true });
        try {
          remoteDb.exec('PRAGMA busy_timeout = 2000');
          const resolvedIds = resolveEntryIds(remoteDb, entryIds);
          const placeholders = resolvedIds.map(() => '?').join(',');
          const entries = remoteDb.query<EntryDBRow, string[]>(
            `SELECT * FROM state_entries WHERE entry_id IN (${placeholders})`
          ).all(...resolvedIds);

          const foundIds = new Set(entries.map(e => e.entry_id));

          for (const entry of entries) {
            const obj = processEntryRow(remoteDb, entry, input);
            obj.project_id = projectRow.name;
            allEntries.push(obj);
          }

          // Report missing entries
          for (const eid of resolvedIds) {
            if (!foundIds.has(eid)) {
              allEntries.push({ entry_id: eid, error: `Entry not found in project: ${projectRow.name}` });
            }
          }
        } finally {
          remoteDb.close();
        }
      } catch (err) {
        for (const eid of entryIds) {
          allEntries.push({ entry_id: eid, error: `Federation resolution failed: ${err instanceof Error ? err.message : String(err)}` });
        }
      }
    }
  }

  return { entries: allEntries };
}

/**
 * Process a single EntryDBRow into the output format with optional history/lineage/related.
 * Extracted from getState to reuse for both local and remote entries.
 */
function processEntryRow(db: Database, entry: EntryDBRow, input: GetStateInput): any {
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
}

// ─── sams_sql Security ──────────────────────────────────────────

/** Project target: tables allowed for write mode — maps table to allowed statement kinds */
const WRITE_ALLOWED_TABLES: Record<string, Set<string>> = {
  'session_agents': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'validation_findings_api': new Set(['INSERT']),
  'delegation_events': new Set(['UPDATE']),
  'project_meta': new Set(['UPDATE']),
};

/** Federation target: tables allowed for write mode — maps table to allowed operation types (§8.6, CP-019, CP-029.09) */
const FEDERATION_WRITE_ALLOWED_TABLES: Record<string, Set<string>> = {
  'registry_entries': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'registry_project_associations': new Set(['INSERT', 'DELETE']),
  'registry_cross_refs': new Set(['INSERT', 'DELETE']),
  'project_groups': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'project_group_members': new Set(['INSERT', 'DELETE']),
};

/** Delegation events enrichment columns that can be updated */
const DELEGATION_ENRICHMENT_COLUMNS = new Set([
  'quality_score', 'quality_label', 'context_package_type', 'output_mode',
]);

/** Recoverable application tables allowed through sams_sql maintenance mode Class B (CP-052). */
const MAINTENANCE_ALLOWED_TABLES: Record<string, Set<string>> = {
  'state_entries': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'session_agents': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'delegation_events': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'validation_findings': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'retrieval_feedback': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'coactivation_pairs': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'transition_counts': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'sessions': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'injection_log': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'state_lineage': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'project_meta': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'state_nodes': new Set(['INSERT', 'UPDATE', 'DELETE']),
  'state_edges': new Set(['INSERT', 'UPDATE', 'DELETE']),
};

const STATE_ENTRY_CLASS_A_COLUMNS = new Set([
  'content',
  'title',
  'section',
  'tags',
  'triggers',
  'content_hash',
  'estimated_tokens',
  'compact_summary',
  'embedding_status',
  'metadata',
] as const);

const FROZEN_COLUMN_MESSAGES: Record<string, string> = {
  created_at: '`created_at` is the immutable creation-audit timestamp; it is not editable.',
  modified_at: '`modified_at` is maintained automatically by the update path; it is not independently editable.',
  executor_session_id: '`executor_session_id` is auto-recorded by SAMS; use `director_session_id` for attribution corrections (CP-053).',
  merge_generation: '`merge_generation` is a derived lineage counter set by `sams_merge`; it is not independently editable.',
  version: '`version` is the optimistic-lock counter managed by `sams_update`; it is not independently editable.',
};

/** Dangerous SQL keywords that are ALWAYS rejected */
const FORBIDDEN_KEYWORDS = /\b(DROP|ALTER|CREATE|ATTACH|DETACH)\b/i;

/** Extension loading function — must be rejected (Layer 3) */
const FORBIDDEN_FUNCTIONS = /\bload_extension\b/i;

/** Write keywords for detection */
const WRITE_KEYWORDS = /\b(INSERT|UPDATE|DELETE)\b/i;

/** The sole ordinary-mode project_meta INSERT shape accepted by CP-066. */
export const MIGRATION_MANIFEST_INSERT_SQL = 'INSERT INTO project_meta (key, value) VALUES (?, ?)';

interface OrdinarySqlPlan {
  kind: 'ordinary';
}

type SqlParam = string | number | boolean | null | bigint;

const SQLITE_INT64_MIN = -(1n << 63n);
const SQLITE_INT64_MAX = (1n << 63n) - 1n;

interface SqlWriteAuditSnapshot {
  reason: string | null;
  queryFingerprint: string;
  paramsJson: string;
}

interface MigrationManifestInsertPlan {
  kind: 'project_meta_migration_manifest_insert';
  manifest: MigrationManifestV1;
  canonicalJson: string;
  audit: SqlWriteAuditSnapshot;
}

interface ProjectMetaUpdatePlan {
  kind: 'project_meta_update';
  key: string;
  value: string;
  audit: SqlWriteAuditSnapshot;
}

type SqlValidationPlan = OrdinarySqlPlan | MigrationManifestInsertPlan | ProjectMetaUpdatePlan;

const ORDINARY_SQL_PLAN: OrdinarySqlPlan = { kind: 'ordinary' };
const SQL_STRING_LITERAL_SOURCE = "'(?:''|[^'])*'";
const PROJECT_META_UPDATE_PATTERN = new RegExp(
  `^\\s*UPDATE\\s+project_meta\\s+SET\\s+value\\s*=\\s*(${SQL_STRING_LITERAL_SOURCE}|\\?)`
    + `\\s+WHERE\\s+key\\s*=\\s*(${SQL_STRING_LITERAL_SOURCE}|\\?)\\s*$`,
  'i',
);

function assertOrdinarySqlMode(mode: unknown): asserts mode is 'read' | 'write' {
  if (mode !== 'read' && mode !== 'write') {
    throw new SqlSecurityError(
      `Invalid sams_sql mode ${JSON.stringify(mode)}. Expected "read" or "write".`,
      'invalid_mode',
    );
  }
}

function assertSqlTarget(target: unknown): asserts target is 'project' | 'federation' {
  if (target !== 'project' && target !== 'federation') {
    throw new SqlSecurityError(
      `Invalid sams_sql target ${JSON.stringify(target)}. Expected "project" or "federation".`,
      'invalid_target',
    );
  }
}

function safeSqlParamType(value: unknown): string {
  if (value === null) return 'null';
  try {
    if (Array.isArray(value)) return 'array';
    if (value instanceof Uint8Array) return 'Uint8Array';
  } catch {
    // A revoked/adversarial Proxy is still an object and must reject without invoking coercion.
  }
  return typeof value;
}

function invalidSqlParam(index: number, received: string, detail?: string): never {
  throw new SqlSecurityError(
    `params[${index}] must be a string, finite number, boolean, null, or signed 64-bit bigint; received ${received}${detail ? ` (${detail})` : ''}.`,
    'invalid_sql_param',
  );
}

function validateOrdinaryWriteParams(params: readonly unknown[]): SqlParam[] {
  const validated: SqlParam[] = [];
  for (let index = 0; index < params.length; index += 1) {
    const param = params[index];
    if (param === null) {
      validated.push(null);
      continue;
    }
    switch (typeof param) {
      case 'string':
      case 'boolean':
        validated.push(param);
        break;
      case 'number':
        if (!Number.isFinite(param)) invalidSqlParam(index, 'number', 'non-finite');
        validated.push(param);
        break;
      case 'bigint':
        if (param < SQLITE_INT64_MIN || param > SQLITE_INT64_MAX) {
          invalidSqlParam(index, 'bigint', 'outside SQLite signed 64-bit INTEGER range');
        }
        validated.push(param);
        break;
      default:
        invalidSqlParam(index, safeSqlParamType(param));
    }
  }
  return validated;
}

function serializeSqlParamsForAudit(params: readonly SqlParam[]): string {
  return JSON.stringify(params.map(param => typeof param === 'bigint'
    ? { $sams_sql_param: 'bigint', decimal: param.toString(10) }
    : param));
}

function snapshotSqlInput(
  input: SqlInput,
  mode: 'read' | 'write',
  target: 'project' | 'federation',
): SqlInput {
  // Tool inputs are untrusted runtime objects despite their TypeScript shape. Read every
  // request field once and detach mutable arrays before validation so getters/proxies cannot
  // present one statement to the validator and another to execution or audit.
  const query = input.query;
  const rawParams = input.params;
  const rawWriteTables = input.write_tables;
  const reason = input.reason;
  const maxRows = input.max_rows;
  const rawAffectedEntryIds = input.affected_entry_ids;
  return {
    query,
    mode,
    target,
    params: rawParams == null
      ? undefined
      : mode === 'write'
        ? validateOrdinaryWriteParams(rawParams)
        : [...rawParams],
    write_tables: rawWriteTables == null ? undefined : [...rawWriteTables],
    reason,
    max_rows: maxRows,
    affected_entry_ids: rawAffectedEntryIds == null ? undefined : [...rawAffectedEntryIds],
  };
}

function createSqlWriteAuditSnapshot(input: SqlInput): SqlWriteAuditSnapshot {
  return {
    reason: input.reason ?? null,
    queryFingerprint: input.query.substring(0, 500),
    paramsJson: serializeSqlParamsForAudit(input.params ?? []),
  };
}

function buildMigrationManifestInsertPlan(
  input: SqlInput,
  audit: SqlWriteAuditSnapshot,
): MigrationManifestInsertPlan | null {
  if (input.query !== MIGRATION_MANIFEST_INSERT_SQL) return null;

  const mode = input.mode ?? 'read';
  const target = input.target ?? 'project';
  const params = input.params ?? [];
  // A shape near-miss receives no partial authorization. Fall through to the
  // ordinary UPDATE-only operation map, which rejects project_meta INSERT.
  if (mode !== 'write'
      || target !== 'project'
      || !Array.isArray(input.write_tables)
      || input.write_tables.length !== 1
      || input.write_tables[0] !== 'project_meta'
      || typeof input.reason !== 'string'
      || input.reason.trim().length === 0
      || !Array.isArray(params)
      || params.length !== 2
      || params[0] !== 'migration_manifest'
      || typeof params[1] !== 'string') {
    return null;
  }
  if (new TextEncoder().encode(params[1]).byteLength > MIGRATION_MANIFEST_MAX_UTF8_BYTES) {
    throw new SqlSecurityError(
      `Migration manifest JSON exceeds ${MIGRATION_MANIFEST_MAX_UTF8_BYTES} UTF-8 bytes.`,
      'migration_manifest_too_large',
    );
  }

  try {
    const parsed = parseCanonicalMigrationManifestV1Json(params[1]);
    return {
      kind: 'project_meta_migration_manifest_insert',
      manifest: parsed.manifest,
      canonicalJson: parsed.canonical_json,
      audit,
    };
  } catch (error) {
    throw new SqlSecurityError(
      `Invalid MigrationManifestV1: ${error instanceof Error ? error.message : String(error)}`,
      'invalid_migration_manifest',
    );
  }
}

function decodeOrdinaryUpdateToken(
  token: string,
  params: readonly unknown[],
  cursor: { index: number },
  field: 'value' | 'key',
): string {
  if (token !== '?') {
    return token.slice(1, -1).replace(/''/g, "'");
  }
  if (cursor.index >= params.length || typeof params[cursor.index] !== 'string') {
    throw new SqlSecurityError(
      `The project_meta ${field} placeholder must resolve to a string.`,
      'project_meta_update_shape',
    );
  }
  return params[cursor.index++] as string;
}

function parseProjectMetaUpdatePlan(
  sql: string,
  params: readonly unknown[],
  audit: SqlWriteAuditSnapshot,
): ProjectMetaUpdatePlan {
  const match = PROJECT_META_UPDATE_PATTERN.exec(sql);
  if (!match) {
    throw new SqlSecurityError(
      'project_meta UPDATE must be exactly: UPDATE project_meta SET value = <string literal|?> WHERE key = <string literal|?>.',
      'project_meta_update_shape',
    );
  }

  const cursor = { index: 0 };
  const value = decodeOrdinaryUpdateToken(match[1], params, cursor, 'value');
  const key = decodeOrdinaryUpdateToken(match[2], params, cursor, 'key');
  if (cursor.index !== params.length) {
    throw new SqlSecurityError(
      'project_meta UPDATE parameter count must exactly match its unnumbered positional placeholders.',
      'project_meta_update_shape',
    );
  }
  if (key.trim().length === 0) {
    throw new SqlSecurityError('project_meta UPDATE key must be nonblank.', 'project_meta_update_shape');
  }
  if (key === 'migration_manifest') {
    throw new SqlSecurityError(
      'migration_manifest is immutable through ordinary project_meta UPDATE.',
      'migration_manifest_immutable',
    );
  }
  return { kind: 'project_meta_update', key, value, audit };
}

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
 * Handles INSERT OR IGNORE INTO, INSERT OR REPLACE INTO, etc.
 */
function extractTargetTable(sql: string): string | null {
  const upper = sql.trim().toUpperCase();

  // INSERT [OR IGNORE|REPLACE|ABORT|ROLLBACK|FAIL] INTO table_name
  const insertMatch = upper.match(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(\w+)/);
  if (insertMatch) return insertMatch[1].toLowerCase();

  // UPDATE [OR IGNORE|REPLACE|ABORT|ROLLBACK|FAIL] table_name SET
  const updateMatch = upper.match(/UPDATE\s+(?:OR\s+\w+\s+)?(\w+)\s+SET/);
  if (updateMatch) return updateMatch[1].toLowerCase();

  // DELETE FROM table_name
  const deleteMatch = upper.match(/DELETE\s+FROM\s+(\w+)/);
  if (deleteMatch) return deleteMatch[1].toLowerCase();

  return null;
}

/**
 * Layer 3: Pre-execution SQL validation.
 * Validates statement type, target table, and forbidden patterns.
 * Target-aware: federation target has different write governance than project target (CP-019).
 */
function validateSql(
  sql: string,
  mode: 'read' | 'write',
  writeTables?: string[],
  target: 'project' | 'federation' = 'project',
  options?: {
    allowedTables?: Record<string, Set<string>>;
    skipProjectColumnRestrictions?: boolean;
    input?: SqlInput;
    audit?: SqlWriteAuditSnapshot;
  },
): SqlValidationPlan {
  // Defense-in-depth for both current callers (ordinary executor and maintenance validator)
  // and any future internal caller: routing discriminants are never inferred by fallthrough.
  assertOrdinarySqlMode(mode);
  assertSqlTarget(target);

  // Multi-statement prevention: reject semicolons
  // CP-032.05: Strip single-quoted string literals before checking for semicolons
  const sqlWithoutStrings = sql.replace(/'[^']*'/g, '');
  if (sqlWithoutStrings.includes(';')) {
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

  // Always reject destructive DDL statements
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

    const allowedTables = options?.allowedTables ?? (target === 'federation'
      ? FEDERATION_WRITE_ALLOWED_TABLES
      : WRITE_ALLOWED_TABLES);

    // Validate each declared write table against target-appropriate allowlist
    for (const table of writeTables) {
      if (!allowedTables[table]) {
        throw new SqlSecurityError(
          `Table "${table}" is not in the allowed ${target} write tables. Allowed: ${Object.keys(allowedTables).join(', ')}`,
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

    // CP-066: the exact manifest INSERT is classified only after universal/declaration
    // checks and before the ordinary project_meta UPDATE-only operation map rejects it.
    if (target === 'project' && options?.input && options.audit) {
      const manifestPlan = buildMigrationManifestInsertPlan(options.input, options.audit);
      if (manifestPlan) return manifestPlan;
    }

    // Validate statement type is allowed for this table (per-table operation-type validation)
    const allowedOps = allowedTables[targetTable];
    if (!allowedOps || !allowedOps.has(stmtType)) {
      throw new SqlSecurityError(
        `${stmtType} is not allowed on table "${targetTable}". Allowed: ${Array.from(allowedOps || []).join(', ')}.`,
        'forbidden_operation'
      );
    }

    // Project-specific column restrictions
    if (target === 'project' && !options?.skipProjectColumnRestrictions) {
      if (targetTable === 'project_meta' && stmtType === 'UPDATE') {
        if (!options?.audit) {
          throw new SqlSecurityError(
            'Validated project_meta UPDATE is missing its immutable audit snapshot.',
            'missing_audit_snapshot',
          );
        }
        return parseProjectMetaUpdatePlan(sql, options?.input?.params ?? [], options.audit);
      }
      if (targetTable === 'delegation_events' && stmtType === 'UPDATE') {
        // Only allow UPDATE on enrichment columns
        const setClause = sql.match(/SET\s+(.+?)(?:WHERE|$)/is)?.[1] ?? '';
        const columns = setClause.split(',').map(c => c.trim().split(/\s*=/)[0].trim().toLowerCase());
        for (const col of columns) {
          if (col && !DELEGATION_ENRICHMENT_COLUMNS.has(col)) {
            throw new SqlSecurityError(
              `Column "${col}" is not an enrichment column on delegation_events.`,
              'forbidden_column'
            );
          }
        }
      }
    }

    // Federation-specific: no UPDATE on junction tables
    if (target === 'federation') {
      if (stmtType === 'UPDATE' && (targetTable === 'registry_project_associations' || targetTable === 'registry_cross_refs')) {
        throw new SqlSecurityError(
          `UPDATE is not allowed on junction table "${targetTable}". Use DELETE+INSERT to replace rows.`,
          'forbidden_operation'
        );
      }
    }
  }

  return ORDINARY_SQL_PLAN;
}

interface MaintenancePolicy {
  stmtType: string;
  targetTable: string;
  writtenColumns: string[];
  maxRows: number;
}

function normalizeSqlIdentifier(raw: string): string | null {
  const trimmed = raw.trim();
  const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1)
    : trimmed;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(unquoted)) return null;
  return unquoted.toLowerCase();
}

function stripSingleQuotedStrings(sql: string): string {
  return sql.replace(/'([^']|'')*'/g, "''");
}

function countPlaceholders(sql: string): number {
  return (stripSingleQuotedStrings(sql).match(/\?(?:\d+)?/g) ?? []).length;
}

function extractUpdateSetClause(sql: string): string {
  const match = sql.match(/\bSET\b\s+(.+?)(?:\bWHERE\b|$)/is);
  if (!match) {
    throw new SqlSecurityError(
      'Could not parse UPDATE SET clause for maintenance column classification.',
      'parse_error',
    );
  }
  const setClause = match[1].trim();
  if (!setClause || /[()]/.test(stripSingleQuotedStrings(setClause))) {
    throw new SqlSecurityError(
      'Ambiguous UPDATE SET clause. Use simple column assignments for sams_sql maintenance mode.',
      'parse_error',
    );
  }
  return setClause;
}

function extractUpdateColumns(sql: string): string[] {
  const setClause = extractUpdateSetClause(sql);
  const columns = setClause.split(',').map(part => {
    const lhs = part.split('=')[0]?.trim() ?? '';
    const col = normalizeSqlIdentifier(lhs);
    if (!col) {
      throw new SqlSecurityError(
        `Could not parse maintenance UPDATE column from assignment "${part.trim()}".`,
        'parse_error',
      );
    }
    return col;
  });
  if (columns.length === 0) {
    throw new SqlSecurityError('No UPDATE columns found.', 'parse_error');
  }
  return columns;
}

function extractInsertColumns(sql: string, targetTable: string): string[] {
  const escaped = targetTable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = sql.match(new RegExp(`INSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+${escaped}\\s*\\(([^)]+)\\)`, 'i'));
  if (!match) {
    throw new SqlSecurityError(
      `INSERT INTO ${targetTable} requires an explicit column list for sams_sql maintenance mode.`,
      'missing_column_list',
    );
  }
  const columns = match[1].split(',').map(part => {
    const col = normalizeSqlIdentifier(part);
    if (!col) {
      throw new SqlSecurityError(
        `Could not parse maintenance INSERT column "${part.trim()}".`,
        'parse_error',
      );
    }
    return col;
  });
  if (columns.length === 0) {
    throw new SqlSecurityError('No INSERT columns found.', 'parse_error');
  }
  return columns;
}

function extractWrittenColumns(sql: string, stmtType: string, targetTable: string): string[] {
  if (stmtType === 'UPDATE') return extractUpdateColumns(sql);
  if (stmtType === 'INSERT') return extractInsertColumns(sql, targetTable);
  return [];
}

/** Volatile / nondeterministic SQL functions refused in a maintenance WHERE clause (DD-5/DD-13):
 *  they can desync the before-image SELECT from the row(s) the DML actually mutates. Tested against
 *  the RAW WHERE text because the date/time forms key off the `'now'`/`'localtime'` string modifiers.
 *  Also refuses the NO-ARGUMENT date/time forms (`datetime()`, `date()`, `time()`, `julianday()`,
 *  `unixepoch()`) — SQLite evaluates these as the current time (verified in bun:sqlite), so they are
 *  volatile despite having no `'now'` literal. `random()`/`randomblob()` are volatile regardless of
 *  args. Deterministic constant/column forms like `datetime('2020-01-01')` or `datetime(<column>)`
 *  are allowed (they have content inside the parens). */
const VOLATILE_PREDICATE = /\brandom\s*\(|\brandomblob\s*\(|\bcurrent_(?:timestamp|time|date)\b|\b(?:datetime|date|time|julianday|unixepoch)\s*\(\s*\)|'now'|'localtime'/i;

/**
 * Fail-closed parameter-alignment + volatile-predicate guard for maintenance UPDATE/DELETE
 * (DD-13 / DD-5). The logical-row cap and the before-image depend on whereParamsForUpdate slicing the
 * WHERE params correctly and on the before-image SELECT matching the same rowset the DML mutates.
 * Refuse anything whose alignment cannot be reliably reconstructed rather than risk a silent
 * under-block:
 *  - numbered/mixed placeholders (?N): cannot be positionally sliced, and the LIMIT ? appended by
 *    captureBeforeImage would collide with the explicit numbering.
 *  - a literal "?" inside a string literal: raw vs string-stripped placeholder counts diverge, so the
 *    SET/WHERE param split would be miscounted — bind the value instead.
 *  - volatile/nondeterministic predicate functions: the before-image SELECT and the DML can match
 *    different rows across the two evaluations.
 * INSERT has no WHERE / before-image slicing, so it is exempt.
 */
function assertMaintenanceParamSafety(query: string, stmtType: string): void {
  if (stmtType !== 'UPDATE' && stmtType !== 'DELETE') return;
  const stripped = stripSingleQuotedStrings(query);
  // (1) Numbered / mixed placeholder styles.
  if (/\?\d/.test(stripped)) {
    throw new SqlSecurityError(
      'Numbered placeholders (?N) are not supported in sams_sql maintenance mode; use positional "?" placeholders so the before-image row cap aligns with the statement.',
      'param_alignment',
    );
  }
  // (1b) Named / bound parameter markers (:name, @name, $name). bun:sqlite silently binds positional
  //      args to a named-parameter statement (verified — it does NOT throw), and the before-image
  //      slicing (countPlaceholders) counts only "?", so a named-param statement would misalign the
  //      before-image rowset from the DML — a silent under-block. Refuse fail-closed; maintenance
  //      statements must use positional "?".
  if (/[:@$]\w/.test(stripped)) {
    throw new SqlSecurityError(
      'Named/bound parameters (:name, @name, $name) are not supported in sams_sql maintenance mode; use positional "?" placeholders so the before-image row cap aligns with the statement.',
      'param_alignment',
    );
  }
  // (2) "?" inside a string literal — raw vs string-stripped placeholder counts diverge.
  const rawPlaceholders = (query.match(/\?/g) ?? []).length;
  const realPlaceholders = (stripped.match(/\?/g) ?? []).length;
  if (rawPlaceholders !== realPlaceholders) {
    throw new SqlSecurityError(
      'A "?" appears inside a string literal in this maintenance statement; the before-image row cap cannot reliably align parameters. Bind the value with a positional placeholder instead.',
      'param_alignment',
    );
  }
  // (3) Volatile / nondeterministic predicate in the WHERE clause.
  const where = extractWhereClause(query);
  if (where && VOLATILE_PREDICATE.test(where)) {
    throw new SqlSecurityError(
      "Volatile/nondeterministic functions (random(), datetime('now'), CURRENT_TIMESTAMP, ...) are not allowed in a sams_sql maintenance WHERE clause; they can desync the before-image row cap from the rows actually affected.",
      'volatile_predicate',
    );
  }
}

function validateMaintenancePolicy(input: MaintenanceSqlInput): MaintenancePolicy {
  const params = input.params ?? [];
  const maxRows = input.max_rows ?? 1;
  if (!Number.isInteger(maxRows) || maxRows < 1) {
    throw new SqlSecurityError('max_rows must be an integer >= 1.', 'invalid_max_rows');
  }
  if (maxRows > MAX_MAINTENANCE_ROWS) {
    throw new SqlSecurityError(
      `max_rows ${maxRows} exceeds the hard maintenance cap ${MAX_MAINTENANCE_ROWS}. Use a migration for larger changes.`,
      'max_rows_exceeds_cap',
    );
  }
  if (!input.reason || input.reason.trim().length === 0) {
    throw new SqlSecurityError('reason is required for sams_sql maintenance mode.', 'missing_reason');
  }
  const queryWithoutStrings = stripSingleQuotedStrings(input.query);
  if (/\b(RETURNING|ORDER\s+BY|LIMIT)\b/i.test(queryWithoutStrings)) {
    throw new SqlSecurityError(
      'RETURNING, ORDER BY, and LIMIT are not accepted by sams_sql maintenance mode; use a simple bounded DML statement plus max_rows.',
      'parse_error',
    );
  }
  if (/\bOR\s+REPLACE\b/i.test(queryWithoutStrings)
      || /\bON\s+CONFLICT\b/i.test(queryWithoutStrings)
      || /\bDO\s+UPDATE\b/i.test(queryWithoutStrings)) {
    throw new SqlSecurityError(
      'Conflict-resolution DML forms (OR REPLACE, ON CONFLICT, DO UPDATE) are not accepted by sams_sql maintenance mode because they can bypass the before-image and reversibility model.',
      'conflict_dml_refused',
    );
  }

  validateSql(input.query, 'write', input.write_tables, 'project', {
    allowedTables: MAINTENANCE_ALLOWED_TABLES,
    skipProjectColumnRestrictions: true,
  });

  const stmtType = extractStatementType(input.query);
  const targetTable = extractTargetTable(input.query);
  if (!targetTable) {
    throw new SqlSecurityError('Could not determine target table from maintenance SQL.', 'parse_error');
  }
  if (MAINTENANCE_HARD_FLOOR_TABLES.has(targetTable as any) || targetTable.startsWith('sqlite_')) {
    throw new SqlSecurityError(
      `Table "${targetTable}" is a Class-C maintenance hard floor and cannot be raw-edited.`,
      'hard_floor_table',
    );
  }
  if (params.length > 999) {
    throw new SqlSecurityError('Too many SQL parameters.', 'too_many_params');
  }

  // DD-13 / DD-5: fail-closed param-alignment + volatile-predicate guard (UPDATE/DELETE only).
  assertMaintenanceParamSafety(input.query, stmtType);

  const writtenColumns = extractWrittenColumns(input.query, stmtType, targetTable);
  if (targetTable === 'state_entries') {
    if (stmtType === 'DELETE') {
      throw new SqlSecurityError(
        'Hard DELETE FROM state_entries is refused. Use lifecycle fields (invalid_at / epistemic_status) or governed supersession.',
        'hard_delete_state_entries',
      );
    }
    for (const col of writtenColumns) {
      if (STATE_ENTRY_CLASS_A_COLUMNS.has(col as any)) {
        throw new SqlSecurityError(
          `Column "${col}" is part of the content/FTS/derived nexus. Use sams_update or sams_supersede so SAMS re-hashes, re-embeds, re-tokenizes, and syncs FTS inline; sams_sql maintenance mode offers no raw content path.`,
          'class_a_redirect',
        );
      }
    }
    for (const col of writtenColumns) {
      if (col === 'id' || col === 'entry_id') {
        throw new SqlSecurityError(
          `Mutation of state_entries identity column "${col}" is a Class-C hard floor.`,
          'identity_column',
        );
      }
      if (col === 'type') {
        throw new SqlSecurityError(
          'Reclassification changes type-derived fields; use sams_update or sams_supersede with the type parameter so injection_priority and foundational are re-derived. sams_sql maintenance mode does not re-derive.',
          'type_reclassify_redirect',
        );
      }
      if (Object.hasOwn(FROZEN_COLUMN_MESSAGES, col)) {
        throw new SqlSecurityError(FROZEN_COLUMN_MESSAGES[col], 'frozen_column');
      }
      if (!STATE_ENTRIES_MAINTENANCE_SAFE_COLUMNS.has(col as any)) {
        throw new SqlSecurityError(
          `Column "${col}" is not in the state_entries maintenance safe-column allowlist.`,
          'forbidden_column',
        );
      }
    }
  }

  return { stmtType, targetTable, writtenColumns, maxRows };
}

function extractWhereClause(sql: string): string | null {
  const match = sql.match(/\bWHERE\b\s+(.+)$/is);
  if (!match) return null;
  const where = match[1].trim();
  return where.length > 0 ? where : null;
}

function whereParamsForUpdate(sql: string, params: SqlParam[]): SqlParam[] {
  if (/\?\d+/.test(stripSingleQuotedStrings(sql))) return params;
  const setClause = extractUpdateSetClause(sql);
  return params.slice(countPlaceholders(setClause));
}

function captureBeforeImage(
  db: Database,
  input: MaintenanceSqlInput,
  policy: MaintenancePolicy,
): Record<string, any>[] {
  if (policy.stmtType === 'INSERT') return [];
  const where = extractWhereClause(input.query);
  const whereParams = policy.stmtType === 'UPDATE'
    ? whereParamsForUpdate(input.query, input.params ?? [])
    : (input.params ?? []);
  const sql = `SELECT * FROM "${policy.targetTable}"${where ? ` WHERE ${where}` : ''} LIMIT ?`;
  return db.query<Record<string, any>, any[]>(sql).all(...whereParams, policy.maxRows + 1);
}

function stringifyFieldValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function insertToolWriteLog(
  db: Database,
  input: MaintenanceSqlInput,
  policy: MaintenancePolicy,
  sessionContext: SessionContext | null | undefined,
  rowsAffected: number,
  sideEffects: Record<string, unknown>,
): string | undefined {
  const actorType = sessionContext ? 'agent' : 'system';
  const actorId = sessionContext?.agent_name ?? 'unknown';
  const sessionId = sessionContext?.session_id ?? null;
  db.prepare(`
    INSERT INTO tool_write_log (
      tool_name, statement_kind, target_table, reason,
      actor_type, actor_id, session_id,
      sql_fingerprint, params_json, rows_affected, side_effects
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'sams_sql',
    policy.stmtType,
    policy.targetTable,
    input.reason,
    actorType,
    actorId,
    sessionId,
    input.query.substring(0, 500),
    JSON.stringify(input.params ?? []),
    rowsAffected,
    JSON.stringify(sideEffects),
  );
  const row = db.query<{ id: number }, []>('SELECT last_insert_rowid() as id').get();
  return row ? `wlog:${row.id}` : undefined;
}

function incrementBackupChangeCounter(db: Database): void {
  db.exec("INSERT OR IGNORE INTO project_meta (key, value) VALUES ('backup_change_counter', '0')");
  db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'");
}

function appendStateEntryMaintenanceAudit(
  db: Database,
  input: MaintenanceSqlInput,
  policy: MaintenancePolicy,
  sessionContext: SessionContext | null | undefined,
  beforeRows: Record<string, any>[],
): number {
  if (policy.targetTable !== 'state_entries' || policy.stmtType !== 'UPDATE' || beforeRows.length === 0) {
    return 0;
  }

  const ids = beforeRows.map(row => Number(row.id)).filter(id => Number.isInteger(id));
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => '?').join(',');
  db.prepare(`UPDATE state_entries SET version = version + 1, modified_at = datetime('now') WHERE id IN (${placeholders})`).run(...ids);
  const afterRows = db.query<Record<string, any>, any[]>(`SELECT * FROM state_entries WHERE id IN (${placeholders})`).all(...ids);
  const afterById = new Map(afterRows.map(row => [Number(row.id), row]));
  const actorType = sessionContext ? 'agent' : 'system';
  const actorId = sessionContext?.agent_name ?? 'unknown';
  const sessionId = sessionContext?.session_id ?? null;
  const historyInsert = db.prepare(`
    INSERT INTO state_history (
      state_entry_id, sequence_number, field_changed, old_value, new_value,
      change_reason, actor_type, actor_id, session_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const auditInsert = db.prepare(`
    INSERT INTO write_audit_log (
      action, target_state_entry_id, decision_reason,
      actor_type, actor_id, session_id, processing_tier
    ) VALUES ('UPDATE', ?, ?, ?, ?, ?, 'rule_based')
  `);
  let historyRows = 0;
  for (const before of beforeRows) {
    const id = Number(before.id);
    const after = afterById.get(id);
    if (!after) continue;
    let seq = db.query<{ seq: number | null }, [number]>(
      'SELECT MAX(sequence_number) AS seq FROM state_history WHERE state_entry_id = ?',
    ).get(id)?.seq ?? 0;
    for (const col of policy.writtenColumns) {
      const oldValue = before[col] ?? null;
      const newValue = after[col] ?? null;
      if (String(oldValue) === String(newValue)) continue;
      seq += 1;
      historyInsert.run(
        id,
        seq,
        col,
        oldValue === null ? null : stringifyFieldValue(oldValue),
        stringifyFieldValue(newValue),
        `[MAINTENANCE_EDIT] ${input.reason}`,
        actorType,
        actorId,
        sessionId,
      );
      historyRows += 1;
    }
    auditInsert.run(id, `[MAINTENANCE_EDIT] ${input.reason}`, actorType, actorId, sessionId);
  }
  return historyRows;
}

function buildMaintenanceSideEffects(
  input: MaintenanceSqlInput,
  policy: MaintenancePolicy,
  beforeRows: Record<string, any>[],
  status: 'committed' | 'rolled_back',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    gate: 'sams_sql:maintenance',
    status,
    reason: input.reason,
    target_table: policy.targetTable,
    operation: policy.stmtType,
    max_rows: policy.maxRows,
    affected_entry_ids: input.affected_entry_ids ?? [],
    written_columns: policy.writtenColumns,
    before_image: {
      table: policy.targetTable,
      truncated: beforeRows.length > policy.maxRows,
      rows: beforeRows.slice(0, policy.maxRows),
    },
    ...extra,
  };
}

/**
 * Execute a human-approved CP-052 maintenance SQL statement (sams_sql mode:'maintenance').
 * Shares sams_sql validation primitives, then applies the maintenance-mode A/B/C policy.
 */
export function executeMaintenanceSQL(
  db: Database,
  input: MaintenanceSqlInput,
  sessionContext?: SessionContext | null,
): { rows: any[]; columns: string[]; row_count: number; write_audit_id?: string; maintenance_notice: string } {
  const params = input.params ?? [];
  const policy = validateMaintenancePolicy(input);
  let beforeRows: Record<string, any>[] = [];

  let inTransaction = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    beforeRows = captureBeforeImage(db, input, policy);
    // DD-13 (Finding E): for INSERT the logical-row count is the target-table COUNT delta, captured
    // inside BEGIN IMMEDIATE immediately before the INSERT. policy.targetTable is already validated
    // against MAINTENANCE_ALLOWED_TABLES (safe to interpolate). Trigger-immune: the only AFTER-INSERT
    // trigger in scope (trg_validation_confidence_reduce on validation_findings) writes to
    // state_entries — a DIFFERENT table — so it cannot inflate the target's own count. (Invariant:
    // this holds as long as no AFTER-INSERT trigger on a maintenance-allowed target reduces that
    // target's own row count; a trigger that inserts into the target would only over-block, never under.)
    const insertCountBefore = policy.stmtType === 'INSERT'
      ? (db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM "${policy.targetTable}"`).get()?.c ?? 0)
      : 0;
    const result = db.prepare(input.query).run(...params);
    // Finding E fix (CP-052 redesign): the blast cap counts LOGICAL rows, not driver `.changes`.
    // bun:sqlite's `.run().changes` includes trigger side-effects, so a single logical edit can report
    // >1 and was falsely blocked at max_rows:1 — e.g. state_entries_update_modified's nested same-row
    // modified_at write on UPDATE, and trg_validation_confidence_reduce's state_entries write on an
    // INSERT INTO validation_findings. Logical counts are trigger-immune:
    //  - UPDATE/DELETE → beforeRows.length: the WHERE-matched set captured by the before-image (a SELECT,
    //    bounded by LIMIT maxRows+1 so it detects "> maxRows" via the +1 sentinel).
    //  - INSERT → target-table COUNT delta (no before-image; the AFTER-INSERT trigger writes elsewhere).
    // The guard only ever over-blocks relative to logical intent, never under-blocks.
    const logicalRowCount = policy.stmtType === 'INSERT'
      ? ((db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM "${policy.targetTable}"`).get()?.c ?? 0) - insertCountBefore)
      : beforeRows.length;
    if (logicalRowCount > policy.maxRows) {
      db.exec('ROLLBACK');
      inTransaction = false;
      const sideEffects = buildMaintenanceSideEffects(input, policy, beforeRows, 'rolled_back', {
        rollback_reason: `logical_rows ${logicalRowCount} exceeded max_rows ${policy.maxRows}`,
        driver_changes: result.changes,
      });
      try {
        insertToolWriteLog(db, input, policy, sessionContext, 0, sideEffects);
      } catch (auditErr) {
        samsDebug.warn('tools', 'Failed to audit rolled-back maintenance edit', {
          error: auditErr instanceof Error ? auditErr.message : String(auditErr),
          reason: input.reason,
          target_table: policy.targetTable,
        });
      }
      throw new SqlSecurityError(
        `Maintenance statement would affect ${logicalRowCount} rows, exceeding max_rows ${policy.maxRows}; rolled back.`,
        'row_cap_exceeded',
      );
    }

    const historyRows = appendStateEntryMaintenanceAudit(db, input, policy, sessionContext, beforeRows);
    if (result.changes > 0) incrementBackupChangeCounter(db);
    const sideEffects = buildMaintenanceSideEffects(input, policy, beforeRows, 'committed', {
      state_history_rows: historyRows,
      driver_changes: result.changes,
    });
    const auditId = insertToolWriteLog(db, input, policy, sessionContext, logicalRowCount, sideEffects);
    db.exec('COMMIT');
    inTransaction = false;
    return {
      rows: [],
      columns: [],
      row_count: logicalRowCount,
      write_audit_id: auditId,
      maintenance_notice: 'Maintenance edit executed (sams_sql mode:\'maintenance\'). Ordinary semantic state changes must use sams_update or sams_supersede.',
    };
  } catch (err) {
    if (inTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
    }
    if (err instanceof SqlSecurityError) throw err;
    throw new SqlSecurityError(
      `Maintenance query execution failed: ${err instanceof Error ? err.message : String(err)}`,
      'execution_error',
    );
  }
}

interface MigrationManifestRowSnapshot {
  value: string;
  modified_at: string;
}

function readMigrationManifestSnapshot(db: Database): MigrationManifestRowSnapshot | null {
  return db.query<MigrationManifestRowSnapshot, []>(
    `SELECT value, modified_at FROM project_meta WHERE key = 'migration_manifest'`,
  ).get() ?? null;
}

function sameManifestSnapshot(
  before: MigrationManifestRowSnapshot | null,
  after: MigrationManifestRowSnapshot | null,
): boolean {
  if (before === null || after === null) return before === after;
  return before.value === after.value && before.modified_at === after.modified_at;
}

function insertOrdinaryToolWriteLog(
  db: Database,
  audit: SqlWriteAuditSnapshot,
  sessionContext: SessionContext | null | undefined,
  statementKind: string,
  targetTable: string,
  rowsAffected: number,
): string | undefined {
  const actorType = sessionContext ? 'agent' : 'system';
  const actorId = sessionContext?.agent_name ?? 'unknown';
  const sessionId = sessionContext?.session_id ?? null;
  db.prepare(`
    INSERT INTO tool_write_log (
      tool_name, statement_kind, target_table, reason,
      actor_type, actor_id, session_id,
      sql_fingerprint, params_json, rows_affected
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'sams_sql',
    statementKind,
    targetTable,
    audit.reason,
    actorType,
    actorId,
    sessionId,
    audit.queryFingerprint,
    audit.paramsJson,
    rowsAffected,
  );
  const row = db.query<{ id: number }, []>('SELECT last_insert_rowid() as id').get();
  return row ? `wlog:${row.id}` : undefined;
}

function executeMigrationManifestInsert(
  db: Database,
  plan: MigrationManifestInsertPlan,
  sessionContext: SessionContext | null | undefined,
): { rows: any[]; columns: string[]; row_count: number; write_audit_id?: string } {
  let inTransaction = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;

    const migrationStatus = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'migration_status'`,
    ).get()?.value;
    if (migrationStatus !== 'not_started' && migrationStatus !== 'in_progress') {
      throw new SqlSecurityError(
        `migration_manifest may be inserted only when migration_status is exactly "not_started" or "in_progress"; found ${migrationStatus === undefined ? 'missing' : JSON.stringify(migrationStatus)}.`,
        'migration_manifest_lifecycle',
      );
    }

    const existing = readMigrationManifestSnapshot(db);
    if (existing) {
      let storedCanonical: string;
      try {
        storedCanonical = parseCanonicalMigrationManifestV1Json(existing.value).canonical_json;
      } catch {
        throw new SqlSecurityError(
          'Existing migration_manifest is malformed or noncanonical; ordinary mode cannot repair it.',
          'migration_manifest_conflict',
        );
      }
      if (storedCanonical !== plan.canonicalJson || existing.value !== plan.canonicalJson) {
        throw new SqlSecurityError(
          'Existing migration_manifest differs from the submitted canonical declaration.',
          'migration_manifest_conflict',
        );
      }

      db.exec('COMMIT');
      inTransaction = false;
      return { rows: [], columns: [], row_count: 0 };
    }

    const insertResult = db.prepare(MIGRATION_MANIFEST_INSERT_SQL).run(
      'migration_manifest',
      plan.canonicalJson,
    );
    if (insertResult.changes !== 1) {
      throw new SqlSecurityError(
        `Expected migration_manifest INSERT to affect exactly 1 row; affected ${insertResult.changes}.`,
        'migration_manifest_insert_failed',
      );
    }
    const auditId = insertOrdinaryToolWriteLog(
      db,
      plan.audit,
      sessionContext,
      'INSERT',
      'project_meta',
      1,
    );
    db.exec('COMMIT');
    inTransaction = false;
    return { rows: [], columns: [], row_count: 1, write_audit_id: auditId };
  } catch (error) {
    if (inTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* preserve the original error */ }
    }
    if (error instanceof SqlSecurityError) throw error;
    throw new SqlSecurityError(
      `Migration manifest INSERT failed: ${error instanceof Error ? error.message : String(error)}`,
      'execution_error',
    );
  }
}

function executeProjectMetaUpdate(
  db: Database,
  plan: ProjectMetaUpdatePlan,
  sessionContext: SessionContext | null | undefined,
): { rows: any[]; columns: string[]; row_count: number; write_audit_id?: string } {
  let inTransaction = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    const before = readMigrationManifestSnapshot(db);
    // Execute only the resolved validation plan. Never re-read caller-owned SQL/params after
    // validation: getter/proxy-backed inputs must not create a validate/execute split.
    const result = db.prepare('UPDATE project_meta SET value = ? WHERE key = ?').run(
      plan.value,
      plan.key,
    );
    const after = readMigrationManifestSnapshot(db);
    if (!sameManifestSnapshot(before, after)) {
      throw new SqlSecurityError(
        'Ordinary project_meta UPDATE changed migration_manifest despite the closed-key proof; rolled back.',
        'migration_manifest_immutable',
      );
    }
    const auditId = insertOrdinaryToolWriteLog(
      db,
      plan.audit,
      sessionContext,
      'UPDATE',
      'project_meta',
      result.changes,
    );
    db.exec('COMMIT');
    inTransaction = false;
    return { rows: [], columns: [], row_count: result.changes, write_audit_id: auditId };
  } catch (error) {
    if (inTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* preserve the original error */ }
    }
    if (error instanceof SqlSecurityError) throw error;
    throw new SqlSecurityError(
      `project_meta UPDATE failed: ${error instanceof Error ? error.message : String(error)}`,
      'execution_error',
    );
  }
}

/**
 * Execute SQL against SAMS with governed write access (§5.1, 5-layer security).
 *
 * Read mode: uses readonly connection (Layer 1+2)
 * Write mode: validates, then executes on governed write connection (Layer 3)
 * Both: timeout + row limits (Layer 5)
 *
 * CP-019: target='federation' routes to federation.db with registry write governance.
 */
export function executeSamsSQL(
  db: Database,           // Governed write connection (for write mode, project)
  readonlyDb: Database,   // Readonly connection (for read mode, Layer 1+2)
  input: SqlInput,
  sessionContext?: SessionContext | null,
  federationDb?: Database | null,  // Federation connection (CP-019)
): { rows: any[]; columns: string[]; row_count: number; truncated?: boolean; write_audit_id?: string } {
  // Runtime tool input is untrusted even when TypeScript/schema declarations are narrower.
  // Nullish values retain the documented defaults; every other discriminant must be exact.
  const rawMode: unknown = input.mode;
  const rawTarget: unknown = input.target;
  const mode: unknown = rawMode ?? 'read';
  const target: unknown = rawTarget ?? 'project';

  // CP-052 (C-02): maintenance mode must NEVER reach executeSamsSQL. It routes only through the
  // sams_sql plugin handler (mode:'maintenance' → ctx.ask → executeMaintenanceSQL). This fail-closed
  // guard is both a type necessity (mode is now 3-valued) and defense-in-depth: it also protects the
  // MCP-bridge sams_sql surface (plugin/mcp-bridge.ts), whose handler calls executeSamsSQL directly
  // with NO ctx.ask. MCP sams_sql stays intentionally read/write-only.
  if (mode === 'maintenance') {
    throw new SqlSecurityError(
      'maintenance mode must route through the sams_sql plugin handler',
      'mode_routing_error',
    );
  }
  assertOrdinarySqlMode(mode);
  assertSqlTarget(target);

  // Snapshot each remaining caller-owned field exactly once, detach arrays, and use only this
  // stable request for validation, routing, execution, and audit. This closes TOCTOU via getters,
  // proxies, or later mutation of the caller's request object.
  const request = snapshotSqlInput(input, mode, target);
  const params = request.params ?? [];
  const audit = createSqlWriteAuditSnapshot(request);

  // Layer 3: Pre-execution SQL validation (now target-aware). CP-066 returns
  // typed plans for the exact manifest INSERT and closed project_meta UPDATE.
  const validationPlan = validateSql(request.query, mode, request.write_tables, target, {
    input: request,
    audit,
  });

  // ── Federation target (CP-019) ──────────────────────────
  if (target === 'federation') {
    if (!federationDb) {
      throw new SqlSecurityError(
        'Federation database is not available. Cannot execute federation-target queries.',
        'federation_unavailable'
      );
    }

    if (mode === 'read') {
      try {
        const stmt = federationDb.prepare(request.query);
        // CP-031.03: Use iterate() with early termination instead of all() + slice
        const startTime = performance.now();
        const iter = stmt.iterate(...params) as IterableIterator<Record<string, any>>;
        const results: Record<string, any>[] = [];
        let truncated = false;
        for (const row of iter) {
          if (results.length >= SQL_MAX_ROWS) {
            truncated = true;
            break;
          }
          results.push(row);
        }
        const elapsed = performance.now() - startTime;
        if (elapsed > SQL_QUERY_TIMEOUT_MS) {
          samsDebug.warn('tools', `sams_sql federation query exceeded ${SQL_QUERY_TIMEOUT_MS}ms threshold`, {
            elapsed_ms: Math.round(elapsed),
            query_fingerprint: request.query.substring(0, 200),
            rows_returned: results.length,
          });
        }
        const columns = results.length > 0 ? Object.keys(results[0]) : [];
        return { rows: results, columns, row_count: results.length, truncated: truncated || undefined };
      } catch (err) {
        throw new SqlSecurityError(
          `Federation query execution failed: ${err instanceof Error ? err.message : String(err)}`,
          'execution_error'
        );
      }
    } else {
      // Write to federation DB (governed)
      try {
        const stmt = federationDb.prepare(request.query);
        const result = stmt.run(...params);

        // Audit log — log to PROJECT db's tool_write_log (federation doesn't have one)
        const targetTable = extractTargetTable(request.query) ?? 'unknown';
        const stmtType = extractStatementType(request.query);

        const logStmt = db.prepare(`
          INSERT INTO tool_write_log (
            tool_name, statement_kind, target_table, reason,
            actor_type, actor_id, session_id,
            sql_fingerprint, params_json, rows_affected,
            side_effects
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const actorType = sessionContext ? 'agent' : 'system';
        const actorId = sessionContext?.agent_name ?? 'unknown';
        const sessionId = sessionContext?.session_id ?? null;

        logStmt.run(
          'sams_sql',
          stmtType,
          targetTable,
          audit.reason,
          actorType,
          actorId,
          sessionId,
          audit.queryFingerprint,
          audit.paramsJson,
          result.changes,
          'target:federation',
        );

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
          `Federation write query execution failed: ${err instanceof Error ? err.message : String(err)}`,
          'execution_error'
        );
      }
    }
  }

  // ── Project target (existing behavior) ──────────────────
  if (mode === 'read') {
    // Layer 1+2: Execute on readonly connection
    try {
      const stmt = readonlyDb.prepare(request.query);

      // CP-031.03: Use iterate() with early termination instead of all() + slice
      const startTime = performance.now();
      const iter = stmt.iterate(...params) as IterableIterator<Record<string, any>>;
      const results: Record<string, any>[] = [];
      let truncated = false;
      for (const row of iter) {
        if (results.length >= SQL_MAX_ROWS) {
          truncated = true;
          break;
        }
        results.push(row);
      }

      // Layer 5: Monitor query execution time
      const elapsed = performance.now() - startTime;
      if (elapsed > SQL_QUERY_TIMEOUT_MS) {
        samsDebug.warn('tools', `sams_sql query exceeded ${SQL_QUERY_TIMEOUT_MS}ms threshold`, {
          elapsed_ms: Math.round(elapsed),
          query_fingerprint: request.query.substring(0, 200),
          rows_returned: results.length,
        });
      }

      // Extract column names
      const columns = results.length > 0 ? Object.keys(results[0]) : [];

      return {
        rows: results,
        columns,
        row_count: results.length,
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
    if (validationPlan.kind === 'project_meta_migration_manifest_insert') {
      return executeMigrationManifestInsert(db, validationPlan, sessionContext);
    }
    if (validationPlan.kind === 'project_meta_update') {
      return executeProjectMetaUpdate(db, validationPlan, sessionContext);
    }
    try {
      const stmt = db.prepare(request.query);
      const result = stmt.run(...params);

      // Layer 5: Audit log (tool_write_log)
      const targetTable = extractTargetTable(request.query) ?? 'unknown';
      const stmtType = extractStatementType(request.query);

      const auditId = insertOrdinaryToolWriteLog(
        db,
        audit,
        sessionContext,
        stmtType,
        targetTable,
        result.changes,
      );

      return {
        rows: [],
        columns: [],
        row_count: result.changes,
        write_audit_id: auditId,
      };
    } catch (err) {
      if (err instanceof SqlSecurityError) throw err;
      const targetTable = extractTargetTable(request.query);
      const message = err instanceof Error ? err.message : String(err);
      if (targetTable === 'session_agents' && /FOREIGN KEY constraint failed/i.test(message)) {
        throw new SqlSecurityError(
          'session_agents write failed because session_id does not exist in sessions. Insert or verify the sessions row first, then retry the session_agents write.',
          'session_agents_fk_constraint',
        );
      }
      throw new SqlSecurityError(
        `Write query execution failed: ${message}`,
        'execution_error'
      );
    }
  }
}
