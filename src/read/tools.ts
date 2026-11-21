/**
 * Module 4 — Read Tools (§5.1)
 * sams_get_state, sams_sql
 *
 * CP-012: sams_query and sams_delta removed. Query functionality absorbed
 * into sams_search (query-optional mode). Delta functionality available
 * via sams_sql with change-tracking SQL patterns.
 *
 * ⚠ sams_sql 5-layer security (HM-01-004):
 *   Layer 1: agent reads use native read-only handles; writes/maintenance use governed writable handles
 *   Layer 2: project readDb initially sets PRAGMA query_only
 *   Layer 3: Pre-execution SQL validation (statement + table + function filtering)
 *   Layer 4: fixed-path native extension loading; SQL load_extension is disabled by the tested binding and rejected by Layer 3
 *   Layer 5: elapsed-time monitoring + row limits (no query interruption)
 * ⚠ Tool returns are JSON at API boundary — NO XML wrapping (HM-04-002)
 * ⚠ Deterministic tie-breaking: modified_at DESC, entry_id ASC (HM-03-012)
 */

import { Database } from 'bun:sqlite';
import { watchStatements } from '../core/slow-statement.js';
import { admitDatabaseFrom } from '../core/remote-admission.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  GetStateInput, StateEntry, EntryAddressResult,
  SqlInput,
  MaintenanceSqlInput,
  SessionContext,
  EpistemicStatus,
  ContributionType,
  MigrationManifestV1,
} from '../types.js';
// CP-070 B-01/B-04: the single active-type boundary. DB-derived `type` values stay `string`
// until this helper narrows them; SQL predicates may reduce volume but never replace it.
import { isActiveEntryType } from '../types.js';
import {
  SQL_QUERY_TIMEOUT_MS,
  SQL_MAX_ROWS,
  STATE_ENTRIES_MAINTENANCE_SAFE_COLUMNS,
  MAINTENANCE_HARD_FLOOR_TABLES,
  MAX_MAINTENANCE_ROWS,
} from '../constants.js';
import { SqlSecurityError, SqlExecutionError, ValidationError } from '../errors.js';
import { resolveRegisteredReadProject, openRegisteredReadDb, requireOwnFederationBinding } from '../core/federation.js';
import { findReplacement } from '../core/replacement.js';
import { samsDebug } from '../core/debug.js';
import { composeReadNote } from '../plugin/read-output.js';
import { citedCurrencyFields, citedCurrencyNoteClauses } from './cited-currency.js';
import { anyEntryHoldsLinks, fetchedLinksPart } from './links-display.js';
import { READ_NOTE_LINKS } from '../plugin/read-output-text.js';
import { readJournalImage, journalTimestamp, journalImageChanges, stampWriteId, type JournalImage } from '../write/history.js';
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

export type { EntryAddressResult } from '../types.js';

/** CP-stm-084: exact stored IDs first; aliases may name only the addressed database. */
export function resolveEntryIds(db: Database, entryIds: string[]): EntryAddressResult[] {
  const meta = db.query<{ key: string; value: string }, []>(
    "SELECT key, value FROM project_meta WHERE key IN ('project_uuid', 'project_id', 'project_name')",
  ).all();
  const prefixes = ['project_uuid', 'project_id', 'project_name']
    .map(key => meta.find(row => row.key === key)?.value).filter((value): value is string => !!value);
  const project = meta.find(row => row.key === 'project_name')?.value ?? prefixes[0] ?? 'local';
  // Also used on per-call foreign connections: query-owned statements finalize at close.
  const lookup = db.query<{ entry_id: string; type: string }, [string]>(
    'SELECT entry_id, type FROM state_entries WHERE entry_id = ?',
  );
  return entryIds.map(eid => {
    const direct = lookup.get(eid);
    if (direct) return isActiveEntryType(direct.type) ? { stored_id: direct.entry_id } : { error: 'not_found', project };
    const parts = eid.split(':');
    if (parts.length !== 2 || !parts[0] || !/^[0-9]+$/.test(parts[1])
        || !Number.isSafeInteger(Number(parts[1])) || Number(parts[1]) < 1) {
      return { error: 'malformed', project };
    }
    if (!prefixes.includes(parts[0])) return { error: 'foreign_project', project: parts[0] };
    for (const prefix of prefixes) {
      const row = lookup.get(`${prefix}:${Number(parts[1])}`);
      if (row) return isActiveEntryType(row.type) ? { stored_id: row.entry_id } : { error: 'not_found', project };
    }
    return { error: 'not_found', project };
  });
}

/** Write/rating/lineage callers cannot quietly consume a failed resolution. */
export function requireEntryId(db: Database, id: string, field: string, targetProject?: string): string {
  const [result] = resolveEntryIds(db, [id]);
  if ('stored_id' in result) return result.stored_id;
  if (result.error === 'foreign_project') {
    throw new ValidationError(targetProject
      ? `Entry ${id} belongs to project ${result.project}, not target_project '${targetProject}'.`
      : field === 'source_entry_ids'
        ? `Entry ${id} belongs to project ${result.project}; merge combines entries of one project.`
        : `Entry ${id} belongs to project ${result.project}. Pass target_project:'${result.project}' to change it there.`, field);
  }
  throw new ValidationError(result.error === 'malformed'
    ? `Malformed entry ID: ${id}` : `Entry not found in project ${result.project}: ${id} (missing or retired inactive type)`, field);
}

/** One canonical, currently-active state endpoint (CP-070 B-04f). */
export interface ActiveStateEndpoint {
  /** Canonical entry_id exactly as its home project stores it. */
  entry_id: string;
  /** Federation project id, or `null` when the endpoint resolved in the local database. */
  project_id: string | null;
}

/**
 * Resolve one state-entry endpoint to a single canonical ACTIVE row across the local database
 * and the active federation registry (CP-070 B-04f). This is the module-visible single home for
 * endpoint validation used by rating routing and `transition_counts` maintenance planning (automatic
 * transition recording was retired by CP-stm-090 A-W2); do not reimplement it elsewhere.
 *
 * Contract:
 *  1. resolves the exact canonical local or active-registry project without broad semantic search;
 *  2. opens remote databases READ-ONLY only and selects raw `entry_id,type`;
 *  3. returns an endpoint only when exactly one available project contains it and its raw type is
 *     active;
 *  4. returns `null` for missing, multiply resolved, inactive, malformed, or unavailable endpoints,
 *     without ever opening a writable remote connection or changing a journal mode.
 *
 * Returning `null` is the fail-closed signal: callers MUST perform no DML, audit, or counter
 * effect for that endpoint.
 */
export function resolveActiveStateEndpoint(
  db: Database,
  endpointId: string,
  federationDb?: Database | null,
): ActiveStateEndpoint | null {
  if (typeof endpointId !== 'string' || endpointId.length === 0) return null;

  const parts = endpointId.split(':');
  if (parts.length !== 2) return null; // malformed / unresolvable without a project prefix
  const [prefix, seq] = parts;
  if (prefix.length === 0 || seq.length === 0) return null;

  // Resolve local identity before accepting any local row. Parsing and identity checks precede
  // local acceptance so a malformed-but-physically-present ID cannot bypass B-04f.
  const meta = db.query<{ key: string; value: string }, []>(
    `SELECT key, value FROM project_meta WHERE key IN ('project_uuid', 'project_id', 'project_name')`,
  ).all();
  const localUuid = meta.find(row => row.key === 'project_uuid')?.value ?? null;
  const localNames = new Set(meta
    .filter(row => row.key === 'project_id' || row.key === 'project_name')
    .map(row => row.value));

  // An exact physical row is a local claim even when its prefix is not local metadata. A normal
  // display-form request additionally claims the canonical local UUID row only when the prefix
  // actually identifies this project. Multiple distinct local rows or any inactive local claim
  // fail closed rather than selecting one by query order.
  const localCandidateIds = new Set<string>([endpointId]);
  if (localUuid && (prefix === localUuid || localNames.has(prefix))) {
    localCandidateIds.add(`${localUuid}:${seq}`);
  }
  const localPlaceholders = [...localCandidateIds].map(() => '?').join(', ');
  const localRows = db.query<{ entry_id: string; type: string }, string[]>(
    `SELECT entry_id, type FROM state_entries WHERE entry_id IN (${localPlaceholders})`,
  ).all(...localCandidateIds);
  if (localRows.some(row => !isActiveEntryType(row.type)) || localRows.length > 1) return null;
  const localEndpoint = localRows.length === 1
    ? { entry_id: localRows[0].entry_id, project_id: null }
    : null;

  // ── Competing remote claims through the ACTIVE federation registry ──
  // The local project may also be registered in federation.db. Exclude only that exact project
  // identity; any other id/name match competes with a local claim and makes routing ambiguous.
  if (!federationDb) return localEndpoint;

  let projects: Array<{ id: string; path: string; name: string; db_relative: string }>;
  try {
    projects = federationDb.query<{ id: string; path: string; name: string; db_relative: string }, [string, string]>(
      'SELECT id, path, name, db_relative FROM projects WHERE (id = ? OR name = ?) AND active = 1',
    ).all(prefix, prefix);
  } catch {
    return null; // registry unavailable — fail closed
  }
  const competingProjects = projects.filter(project => localUuid === null || project.id !== localUuid);
  if (localEndpoint) return competingProjects.length === 0 ? localEndpoint : null;

  // Exactly one non-local active project may claim the endpoint; id/name ambiguity fails closed.
  if (competingProjects.length !== 1) return null;
  const project = competingProjects[0];

  let remoteDb: Database;
  try {
    const dbPath = join(project.path, project.db_relative);
    admitDatabaseFrom(federationDb, dbPath);
    if (!existsSync(dbPath)) return null;
    // READ-ONLY only: no writable handle, no PRAGMA journal_mode, no -wal/-shm sidecars.
    remoteDb = watchStatements(new Database(dbPath, { readonly: true }), 'project-remote-read');
  } catch {
    return null; // unavailable — fail closed
  }
  try {
    remoteDb.exec('PRAGMA busy_timeout = 2000');
    const remoteCandidateIds = new Set([endpointId, `${project.id}:${seq}`]);
    const placeholders = [...remoteCandidateIds].map(() => '?').join(', ');
    const remoteRows = remoteDb.query<{ entry_id: string; type: string }, string[]>(
      `SELECT entry_id, type FROM state_entries WHERE entry_id IN (${placeholders})`,
    ).all(...remoteCandidateIds);
    if (remoteRows.length !== 1 || !isActiveEntryType(remoteRows[0].type)) return null;
    return { entry_id: remoteRows[0].entry_id, project_id: project.id };
  } catch {
    return null;
  } finally {
    try { remoteDb.close(); } catch { /* ignore close failure */ }
  }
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
): { note?: string; entries: any[]; legacy_counters?: string } {
  if (!input.entry_ids || input.entry_ids.length === 0) {
    return { entries: [] };
  }

  const allEntries: any[] = new Array(input.entry_ids.length);
  const remoteGroups = new Map<string, number[]>();
  const meta = db.query<{ key: string; value: string }, []>(
    "SELECT key, value FROM project_meta WHERE key IN ('project_uuid', 'project_id', 'project_name')",
  ).all();
  const localName = meta.find(row => row.key === 'project_name')?.value
    ?? meta.find(row => row.key === 'project_id')?.value
    ?? meta.find(row => row.key === 'project_uuid')?.value ?? 'local';
  const resolutions = resolveEntryIds(db, input.entry_ids);
  function deliver(home: Database, index: number, result: EntryAddressResult, name: string): void {
    const eid = input.entry_ids[index];
    if (!('stored_id' in result)) {
      allEntries[index] = { entry_id: eid, error: result.error === 'malformed'
        ? `Malformed entry ID: ${eid}` : `Entry not found in project ${name}: ${eid}` };
      return;
    }
    const row = home.query<EntryDBRow, [string]>('SELECT * FROM state_entries WHERE entry_id = ?').get(result.stored_id);
    allEntries[index] = row && isActiveEntryType(row.type)
      ? { ...processEntryRow(home, row, input), project_id: name }
      : { entry_id: eid, error: `Entry not found in project ${name}: ${eid}` };
  }
  resolutions.forEach((result, index) => {
    if ('error' in result && result.error === 'foreign_project') {
      if (!federationDb) {
        allEntries[index] = { entry_id: input.entry_ids[index], error: `Federation unavailable; cannot read project ${result.project}` };
      } else {
        const group = remoteGroups.get(result.project!) ?? [];
        group.push(index);
        remoteGroups.set(result.project!, group);
      }
    } else deliver(db, index, result, localName);
  });

  if (federationDb) {
    for (const [prefix, indices] of remoteGroups) {
      const fail = (error: string) => {
        for (const index of indices) allEntries[index] = { entry_id: input.entry_ids[index], error };
      };
      try {
        // Resolve project by prefix (UUID or name) from federation.db
        const projectRow = federationDb.query<{ id: string; path: string; name: string; db_relative: string }, [string, string]>(
          'SELECT id, path, name, db_relative FROM projects WHERE (id = ? OR name = ?) AND active = 1'
        ).get(prefix, prefix);

        if (!projectRow) {
          fail(`Project not found in federation: ${prefix}`);
          continue;
        }

        const dbPath = join(projectRow.path, projectRow.db_relative);
        admitDatabaseFrom(federationDb, dbPath);
        if (!existsSync(dbPath)) {
          fail(`Project database not found: ${projectRow.name}`);
          continue;
        }

        const remoteDb = watchStatements(new Database(dbPath, { readonly: true }), 'project-remote-read');
        try {
          remoteDb.exec('PRAGMA busy_timeout = 2000');
          const results = resolveEntryIds(remoteDb, indices.map(index => input.entry_ids[index]));
          indices.forEach((index, n) => deliver(remoteDb, index, results[n], projectRow.name));
        } finally {
          remoteDb.close();
        }
      } catch (err) {
        fail(`Federation resolution failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // CP-stm-090 Q16: state_entries rows carry the legacy scoring counters (SELECT *), so a result
  // holding any entry says once what they are. The native tool removes it with the counter fields
  // unless include_scoring is true.
  // CP-stm-100 C-R1: CP-100's clauses of the composed `note`, first so it arrives in part 1.
  // CP-stm-128 §3.5 item 6: the `links` clause once per call, when any returned entry shows a link, carried or not.
  const note = composeReadNote({ ...citedCurrencyNoteClauses(allEntries),
    links: anyEntryHoldsLinks(allEntries) ? READ_NOTE_LINKS : undefined });
  const head = note !== undefined ? { note } : {};
  return allEntries.some(entry => !Object.prototype.hasOwnProperty.call(entry, 'error'))
    ? { ...head, entries: allEntries, legacy_counters: LEGACY_COUNTERS_NOTE }
    : { ...head, entries: allEntries };
}

/** CP-stm-090 A-W1/Q16: what the legacy scoring counters on a state_entries row are now. */
export const LEGACY_COUNTERS_NOTE = 'Legacy scoring counters (storage and retrieval strength, access and utility statistics, negative feedback count, TWU/TWEM and their session anchors): this build no longer updates them automatically; older running builds or sams_sql maintenance edits may still change them. They do not establish current use, usefulness or freshness.';

/**
 * Process a single EntryDBRow into the output format with optional history/lineage/related.
 * Extracted from getState to reuse for both local and remote entries.
 */
function processEntryRow(db: Database, entry: EntryDBRow, input: GetStateInput): any {
  // CP-stm-100 C-R1: own-project cited IDs no longer current, resolved in the entry's home database, immediately
  // before `content` so the list travels with the entry's first fetch part.
  const cited = citedCurrencyFields(db, entry.entry_id, entry.content);
  // CP-stm-128 C5 (§3.8): the links part follows CP-100's fields, immediately before `content`, for the same reason; an
  // entry holding none has no `links` key, and a row from a database without the column shows the predates marker.
  const links = fetchedLinksPart(db, entry as unknown as Record<string, unknown>);
  const obj: any = {};
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'links') continue;
    if (key === 'content') { Object.assign(obj, cited); if (links) obj.links = links; }
    obj[key] = value;
  }
  if (entry.invalid_at !== null) {
    const replacement = findReplacement(db, entry.id);
    obj.superseded_by = replacement.immediate?.entry_id ?? null;
    obj.superseded_via = replacement.immediate?.via ?? null;
    obj.current_successor = replacement.current;
  }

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
  // CP-070 B-04: a coactivation target that resolves to a physically-retained inactive row is
  // excluded before it becomes semantic metadata. Overfetch then narrow so an inactive row does
  // not consume one of the five presented slots. A target that does not resolve in this database
  // is NOT proven inactive (it may be a federated pair), so it is preserved as an identifier.
  if (input.include_related) {
    const related = db.query<CoactivationRow & { related_type: string | null }, [string, string]>(
      `SELECT cp.related_id, cp.coactivation_count,
              (SELECT se.type FROM state_entries se WHERE se.entry_id = cp.related_id) AS related_type
       FROM (
         SELECT b_entry_id AS related_id, coactivation_count
         FROM coactivation_pairs WHERE a_entry_id = ?
         UNION ALL
         SELECT a_entry_id AS related_id, coactivation_count
         FROM coactivation_pairs WHERE b_entry_id = ?
       ) cp
       ORDER BY cp.coactivation_count DESC LIMIT 25`
    ).all(entry.entry_id, entry.entry_id);
    obj.related_entries = related
      .filter(r => r.related_type === null || isActiveEntryType(r.related_type))
      .slice(0, 5)
      .map(r => ({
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
  // CP-stm-126 C3: session_agents left this list; sams_assessment records, corrects and deletes assessments.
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
  // CP-stm-128 §3.5 item 11: the allowlist already refuses `links`; this names the route.
  links: '`links` is written through the write tools, which record the change, check the targets and compare the links against the ones already there. Edit it with `sams_update`: a `links` list for the whole set, or `links_change` to add or remove. Not SQL.',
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

/**
 * CP-070 B-04f: the typed ordinary-write plan for the one allowed public view whose INSERT can
 * reach `state_entries`. `trg_validation_findings_api_insert` resolves `NEW.entry_id` into
 * `validation_findings.state_entry_id`, and a high/critical severity row then fires
 * `trg_validation_confidence_reduce`, which updates confidence/version on `state_entries`.
 * The view and both triggers remain byte-exact; this plan is what makes their existing bytes safe.
 */
interface ValidationFindingInsertPlan {
  kind: 'validation_findings_api_insert';
  /** The exact, unambiguously identified `state_entries.entry_id` this INSERT targets. */
  entryId: string;
  audit: SqlWriteAuditSnapshot;
}

type SqlValidationPlan =
  | OrdinarySqlPlan
  | MigrationManifestInsertPlan
  | ProjectMetaUpdatePlan
  | ValidationFindingInsertPlan;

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

function auditJsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint'
    ? { $sams_sql_param: 'bigint', decimal: value.toString(10) }
    : value;
}

function serializeJsonForAudit(value: unknown): string {
  return JSON.stringify(value, auditJsonReplacer);
}

export function serializeSqlParamsForAudit(params: readonly SqlParam[]): string {
  return serializeJsonForAudit(params);
}

function snapshotSqlInput(
  input: SqlInput,
  mode: 'read' | 'write',
  target: 'project' | 'federation',
): SqlInput {
  const project = input.project;
  if (project !== undefined && (mode !== 'read' || target !== 'project')) {
    throw new ValidationError("project is valid only with mode:'read' and target:'project'; writes and maintenance stay local", 'project');
  }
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
    project,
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
 * Build the typed `validation_findings_api` INSERT plan (CP-070 B-04f).
 *
 * Requires an explicit column list containing `entry_id` exactly once, refuses direct
 * `state_entry_id` assignment (which would bypass the trigger's governed resolution), and maps a
 * single literal or positional `?` to that column. NULL, missing/duplicate columns,
 * expressions/subqueries, named/numbered/misaligned parameters, and any shape whose target cannot
 * be identified exactly all fail closed BEFORE a transaction is opened.
 */
function buildValidationFindingInsertPlan(
  input: SqlInput,
  audit: SqlWriteAuditSnapshot,
): ValidationFindingInsertPlan {
  const params = input.params ?? [];
  const stripped = stripSingleQuotedStrings(input.query);
  if (/\?\d/.test(stripped) || /[:@$]\w/.test(stripped)) {
    ambiguousStateReference('numbered or named parameters cannot be aligned to entry_id');
  }
  if ((input.query.match(/\?/g) ?? []).length !== (stripped.match(/\?/g) ?? []).length) {
    ambiguousStateReference('a "?" inside a string literal breaks parameter alignment');
  }
  if (/\bSELECT\b/i.test(stripped)) {
    ambiguousStateReference('INSERT ... SELECT cannot expose its entry_id statically');
  }

  const columns = extractInsertColumns(input.query, 'validation_findings_api');
  const tokens = extractInsertValueTokens(input.query, 'validation_findings_api');
  if (columns.length !== tokens.length) {
    ambiguousStateReference('INSERT column count does not match its VALUES tuple');
  }
  assertExactPositionalValueTokens(input.query, tokens, params, 'validation_findings_api INSERT');
  if (columns.includes('state_entry_id')) {
    throw new SqlSecurityError(
      'Direct assignment of `state_entry_id` through validation_findings_api is refused; supply '
        + '`entry_id` so the governed view trigger resolves the target state entry.',
      'forbidden_column',
    );
  }

  const entryIdPositions: number[] = [];
  columns.forEach((column, index) => { if (column === 'entry_id') entryIdPositions.push(index); });
  if (entryIdPositions.length === 0) {
    ambiguousStateReference('INSERT omits the entry_id column');
  }
  if (entryIdPositions.length > 1) {
    ambiguousStateReference('duplicate entry_id column');
  }

  const target = entryIdPositions[0];
  let placeholderIndex = 0;
  for (let i = 0; i < target; i += 1) {
    if (tokens[i].trim() === '?') placeholderIndex += 1;
  }
  const value = decodeStateRefToken(tokens[target], placeholderIndex, params, 'entry_id');
  if (typeof value !== 'string' || value.length === 0) {
    ambiguousStateReference('entry_id must bind a nonempty string');
  }
  return { kind: 'validation_findings_api_insert', entryId: value, audit };
}

/** Select the referenced row as raw `id,type` and assert it active (CP-070 B-04f step 3/4). */
function assertValidationFindingTargetActive(db: Database, entryId: string): void {
  const row = db.query<{ id: number; type: string }, [string]>(
    'SELECT id, type FROM state_entries WHERE entry_id = ? LIMIT 1',
  ).get(entryId);
  if (!row) {
    inactiveStateReference('entry_id', entryId, 'not an existing state entry');
  }
  if (!isActiveEntryType(row.type)) {
    inactiveStateReference('entry_id', entryId, 'a retired (inactive) state entry');
  }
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
        // CP-stm-126 C3: one pointer sentence for the assessment table (ordinary write mode only; maintenance keeps it).
        const pointer = !options?.allowedTables && target !== 'federation' && table === 'session_agents'
          ? ' Assessments are recorded, corrected and deleted with sams_assessment.' : '';
        throw new SqlSecurityError(
          `Table "${table}" is not in the allowed ${target} write tables. Allowed: ${Object.keys(allowedTables).join(', ')}${pointer ? `.${pointer}` : ''}`,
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
      // CP-070 B-04f: the one allowed ordinary view write whose trigger chain reaches
      // state_entries gets a typed plan instead of the generic ordinary path.
      if (targetTable === 'validation_findings_api' && stmtType === 'INSERT') {
        if (!options?.input || !options.audit) {
          throw new SqlSecurityError(
            'Validated validation_findings_api INSERT is missing its immutable request/audit snapshot.',
            'missing_audit_snapshot',
          );
        }
        return buildValidationFindingInsertPlan(options.input, options.audit);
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
  /** CP-070 B-04f: exact state-reference plan for this statement (fail-closed when ambiguous). */
  stateRefPlan: StateReferencePlan;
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

// ─── CP-070 B-04f: maintenance state-reference schema ───────────────────────────
//
// Table allowlisting and foreign keys do NOT enforce the active semantic model. Every
// maintenance-allowed table that can reference `state_entries` declares its exact reference
// columns here; the planner below validates each referenced row's raw `type` before DML and
// again inside the write transaction. Exclusions are exact and purpose-stated, never a blanket
// "maintenance is raw" exemption.

/** How a reference column names a state entry. */
type StateRefKind =
  /** INTEGER column referencing `state_entries.id`. */
  | 'entry_pk'
  /** TEXT column referencing `state_entries.entry_id` within this database. */
  | 'entry_id'
  /** TEXT endpoint that may live in this database OR an active federation project. */
  | 'federated_entry_id';

interface StateRefColumn {
  column: string;
  kind: StateRefKind;
  nullable: boolean;
}

interface MaintenanceTableRefSchema {
  /** Exact state-reference columns; empty when the table has none. */
  columns: StateRefColumn[];
  /**
   * Exact, purpose-stated reason this table carries no direct reference validation.
   * Absent for tables whose references ARE validated.
   */
  exclusion?: string;
  /**
   * Observation-time telemetry (CP-070 B-04f `transition_counts`): INSERT and endpoint-changing
   * UPDATE resolve both endpoints federation-wide immediately before DML and again inside the
   * transaction, but a non-endpoint UPDATE/DELETE governs the already-recorded row by exact pair
   * identity and makes NO claim that remote endpoints remain currently active.
   */
  observationTimeOnly?: boolean;
}

const MAINTENANCE_STATE_REFERENCES: Record<string, MaintenanceTableRefSchema> = {
  // Target row itself — validated by the B-04e complete before-row path, not as a column reference.
  state_entries: { columns: [], exclusion: 'target row validated by the complete before-row active check (B-04e)' },
  injection_log: { columns: [{ column: 'state_entry_id', kind: 'entry_pk', nullable: false }] },
  retrieval_feedback: { columns: [{ column: 'state_entry_id', kind: 'entry_pk', nullable: false }] },
  coactivation_pairs: {
    columns: [
      { column: 'a_entry_id', kind: 'entry_id', nullable: false },
      { column: 'b_entry_id', kind: 'entry_id', nullable: false },
    ],
  },
  transition_counts: {
    columns: [
      { column: 'from_entry_id', kind: 'federated_entry_id', nullable: false },
      { column: 'to_entry_id', kind: 'federated_entry_id', nullable: false },
    ],
    observationTimeOnly: true,
  },
  state_lineage: {
    columns: [
      { column: 'synthesized_state_entry_id', kind: 'entry_pk', nullable: false },
      { column: 'source_state_entry_id', kind: 'entry_pk', nullable: true },
    ],
  },
  validation_findings: { columns: [{ column: 'state_entry_id', kind: 'entry_pk', nullable: true }] },
  state_nodes: { columns: [{ column: 'state_entry_id', kind: 'entry_pk', nullable: true }] },
  // PHYSICAL-ONLY EXCLUSION: state_edges.source_id/target_id reference state_nodes, not
  // state_entries. Its transitive state dependency is bounded by active validation of every
  // non-NULL state_nodes.state_entry_id above, and the graph has no live population/output.
  // Any live graph population, node-validation bypass, or direct state reference forces recensus.
  state_edges: { columns: [], exclusion: 'graph edges reference state_nodes (FK-governed), never state_entries directly' },
  // NO-STATE-REFERENCE EXCLUSION — existing table-specific governance is unchanged.
  session_agents: { columns: [], exclusion: 'no state_entries reference' },
  delegation_events: { columns: [], exclusion: 'no state_entries reference' },
  sessions: { columns: [], exclusion: 'no state_entries reference' },
  project_meta: { columns: [], exclusion: 'no state_entries reference' },
};

/** A concrete state reference derived from the statement itself (INSERT values / UPDATE SET). */
type StateReferenceValue = string | bigint | null;

interface PlannedStateRef {
  column: string;
  kind: StateRefKind;
  value: StateReferenceValue;
}

interface StateReferencePlan {
  /** Reference columns declared for this table. */
  schema: MaintenanceTableRefSchema;
  /** References the statement itself assigns (the "resulting" set). */
  statementRefs: PlannedStateRef[];
  /** True when the statement assigns at least one declared reference column. */
  changesReferences: boolean;
}

function ambiguousStateReference(detail: string): never {
  throw new SqlSecurityError(
    `Could not resolve the exact state-entry reference for this maintenance statement (${detail}). `
      + 'Bind each state reference as a single positional "?" placeholder or a plain literal.',
    'ambiguous_state_reference',
  );
}

const CANONICAL_SIGNED_DECIMAL = /^(?:0|[1-9]\d*|-[1-9]\d*)$/;

/**
 * Convert one maintenance `entry_pk` reference to the exact signed-int64 identity SQLite uses.
 * Numbers are accepted only while JS can represent them exactly; string forms must be canonical
 * decimals so validation never proves a rounded/ambiguous identity while SQLite executes another.
 */
function exactSignedInt64Reference(value: unknown, detail: string): bigint {
  let parsed: bigint;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      ambiguousStateReference(`${detail} is an unsafe JavaScript integer; bind a canonical decimal string or bigint`);
    }
    parsed = BigInt(value);
  } else if (typeof value === 'string') {
    if (!CANONICAL_SIGNED_DECIMAL.test(value)) {
      ambiguousStateReference(`${detail} must be a canonical signed decimal integer`);
    }
    try {
      parsed = BigInt(value);
    } catch {
      ambiguousStateReference(`${detail} is not a signed 64-bit integer`);
    }
  } else {
    ambiguousStateReference(`${detail} must be an integer, canonical decimal string, or bigint`);
  }
  if (parsed < SQLITE_INT64_MIN || parsed > SQLITE_INT64_MAX) {
    ambiguousStateReference(`${detail} is outside SQLite's signed 64-bit INTEGER range`);
  }
  return parsed;
}

function exactStateReferenceValue(value: unknown, kind: StateRefKind, detail: string): StateReferenceValue {
  if (value === null) return null;
  if (kind === 'entry_pk') return exactSignedInt64Reference(value, detail);
  if (typeof value === 'string') return value;
  ambiguousStateReference(`${detail} must be a string or NULL`);
}

/** Decode one INSERT/SET value token into its bound value, or fail closed. */
function decodeStateRefToken(
  token: string,
  placeholderIndex: number,
  params: readonly unknown[],
  kind: StateRefKind,
): StateReferenceValue {
  const trimmed = token.trim();
  if (trimmed === '?') {
    if (placeholderIndex >= params.length) {
      ambiguousStateReference('placeholder has no bound parameter');
    }
    const value = params[placeholderIndex];
    return exactStateReferenceValue(value, kind, 'bound state reference');
  }
  if (/^NULL$/i.test(trimmed)) return null;
  if (/^-?\d+$/.test(trimmed)) {
    return exactStateReferenceValue(trimmed, kind, 'bare state-reference literal');
  }
  if (/^'(?:''|[^'])*'$/.test(trimmed)) {
    return exactStateReferenceValue(
      trimmed.slice(1, -1).replace(/''/g, "'"),
      kind,
      'quoted state-reference literal',
    );
  }
  ambiguousStateReference(`unsupported reference expression "${trimmed}"`);
}

/** Split a parenthesised list on top-level commas, refusing nested parens/subqueries. */
function splitTopLevelList(raw: string): string[] {
  if (/[()]/.test(stripSingleQuotedStrings(raw))) {
    ambiguousStateReference('expressions or subqueries in a reference position');
  }
  return raw.split(',').map(part => part.trim());
}

function extractInsertValueTokens(sql: string, targetTable: string): string[] {
  const escaped = targetTable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = sql.match(
    new RegExp(`INSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+${escaped}\\s*\\([^)]+\\)\\s*VALUES\\s*\\(([\\s\\S]+)\\)\\s*$`, 'i'),
  );
  if (!match) {
    ambiguousStateReference('INSERT must use a single explicit VALUES tuple');
  }
  return splitTopLevelList(match[1]);
}

/**
 * Prove that SQLite's positional parameter order is identical to the typed plan's order.
 * A placeholder-bearing expression such as `? + 0` is a real SQLite binding but is not one
 * atomic value token; accepting it would let the planner validate one parameter while DML binds
 * another. Every value-token placeholder must therefore be exactly `?`, and the complete query's
 * positional count must equal the detached parameter array before any transaction or DML.
 */
function assertExactPositionalValueTokens(
  query: string,
  valueTokens: readonly string[],
  params: readonly unknown[],
  context: string,
): void {
  const strippedQuery = stripSingleQuotedStrings(query);
  if (/\?\d/.test(strippedQuery) || /[:@$]\w/.test(strippedQuery)) {
    ambiguousStateReference(`${context} must use unnumbered positional "?" parameters only`);
  }
  for (const token of valueTokens) {
    if (stripSingleQuotedStrings(token).includes('?') && token.trim() !== '?') {
      ambiguousStateReference(
        `${context} contains a placeholder-bearing value expression ${JSON.stringify(token.trim())}`,
      );
    }
  }
  const placeholderCount = countPlaceholders(query);
  if (placeholderCount !== params.length) {
    ambiguousStateReference(
      `${context} has ${placeholderCount} positional placeholders but ${params.length} parameters`,
    );
  }
}

/** Apply exact value-token/parameter alignment to every maintenance DML shape. */
function assertMaintenanceValueTokenAlignment(
  input: MaintenanceSqlInput,
  stmtType: string,
  targetTable: string,
): void {
  const params = input.params ?? [];
  if (stmtType === 'INSERT') {
    assertExactPositionalValueTokens(
      input.query,
      extractInsertValueTokens(input.query, targetTable),
      params,
      `${targetTable} maintenance INSERT`,
    );
    return;
  }
  if (stmtType === 'UPDATE') {
    const assignments = splitTopLevelList(extractUpdateSetClause(input.query));
    const tokens = assignments.map(assignment => {
      const eq = assignment.indexOf('=');
      if (eq < 0) ambiguousStateReference(`unparsable SET assignment ${JSON.stringify(assignment)}`);
      return assignment.slice(eq + 1).trim();
    });
    assertExactPositionalValueTokens(
      input.query,
      tokens,
      params,
      `${targetTable} maintenance UPDATE`,
    );
    return;
  }

  // DELETE has no value token, but exact query/parameter alignment is still required because its
  // before-image SELECT and DML must bind the identical pair of values.
  assertExactPositionalValueTokens(input.query, [], params, `${targetTable} maintenance DELETE`);
}

/**
 * Build the exact reference plan for a maintenance statement (CP-070 B-04f).
 * Fails closed on ambiguous columns, expressions, parameter styles, or shapes.
 */
function buildStateReferencePlan(
  input: MaintenanceSqlInput,
  stmtType: string,
  targetTable: string,
): StateReferencePlan {
  const schema = MAINTENANCE_STATE_REFERENCES[targetTable];
  if (!schema) {
    // A newly allowlisted maintenance table has no classified reference schema — fail closed
    // rather than silently treating it as reference-free.
    throw new SqlSecurityError(
      `Table "${targetTable}" has no CP-070 state-reference classification; maintenance is refused until it is classified.`,
      'unclassified_maintenance_table',
    );
  }
  if (schema.columns.length === 0) {
    return { schema, statementRefs: [], changesReferences: false };
  }

  const params = input.params ?? [];
  const stripped = stripSingleQuotedStrings(input.query);
  // Exact parameter alignment is a precondition for mapping a reference column to its value.
  // UPDATE/DELETE already fail closed in assertMaintenanceParamSafety; INSERT is checked here.
  if (/\?\d/.test(stripped) || /[:@$]\w/.test(stripped)) {
    ambiguousStateReference('numbered or named parameters cannot be aligned to a reference column');
  }
  if ((input.query.match(/\?/g) ?? []).length !== (stripped.match(/\?/g) ?? []).length) {
    ambiguousStateReference('a "?" inside a string literal breaks parameter alignment');
  }

  const byColumn = new Map(schema.columns.map(c => [c.column, c]));
  const statementRefs: PlannedStateRef[] = [];

  if (stmtType === 'INSERT') {
    if (/\bSELECT\b/i.test(stripped)) {
      ambiguousStateReference('INSERT ... SELECT cannot expose its reference values statically');
    }
    const columns = extractInsertColumns(input.query, targetTable);
    const tokens = extractInsertValueTokens(input.query, targetTable);
    if (columns.length !== tokens.length) {
      ambiguousStateReference('INSERT column count does not match its VALUES tuple');
    }
    let placeholderIndex = 0;
    for (let i = 0; i < columns.length; i += 1) {
      const isPlaceholder = tokens[i].trim() === '?';
      const declared = byColumn.get(columns[i]);
      if (declared) {
        if (statementRefs.some(r => r.column === declared.column)) {
          ambiguousStateReference(`duplicate reference column "${declared.column}"`);
        }
        statementRefs.push({
          column: declared.column,
          kind: declared.kind,
          value: decodeStateRefToken(tokens[i], placeholderIndex, params, declared.kind),
        });
      }
      if (isPlaceholder) placeholderIndex += 1;
    }
    // Every non-nullable declared reference must be supplied by an INSERT.
    for (const declared of schema.columns) {
      if (!declared.nullable && !statementRefs.some(r => r.column === declared.column)) {
        ambiguousStateReference(`INSERT omits required reference column "${declared.column}"`);
      }
    }
  } else if (stmtType === 'UPDATE') {
    const assignments = splitTopLevelList(extractUpdateSetClause(input.query));
    let placeholderIndex = 0;
    for (const assignment of assignments) {
      const eq = assignment.indexOf('=');
      if (eq < 0) ambiguousStateReference(`unparsable SET assignment "${assignment}"`);
      const column = normalizeSqlIdentifier(assignment.slice(0, eq));
      const token = assignment.slice(eq + 1).trim();
      const isPlaceholder = token === '?';
      if (column && byColumn.has(column)) {
        const declared = byColumn.get(column)!;
        if (statementRefs.some(r => r.column === declared.column)) {
          ambiguousStateReference(`duplicate reference column "${declared.column}"`);
        }
        statementRefs.push({
          column: declared.column,
          kind: declared.kind,
          value: decodeStateRefToken(token, placeholderIndex, params, declared.kind),
        });
      }
      if (isPlaceholder) placeholderIndex += 1;
    }
  }

  return { schema, statementRefs, changesReferences: statementRefs.length > 0 };
}

function inactiveStateReference(column: string, value: unknown, detail: string): never {
  const rendered = typeof value === 'bigint' ? value.toString(10) : JSON.stringify(value);
  throw new SqlSecurityError(
    `Maintenance statement references state entry ${rendered} through "${column}", `
      + `which is ${detail}. Governed \`sams_sql mode:'read'\` remains the only path to a retired row; `
      + 'repairing one requires separate migration authority.',
    'inactive_state_reference',
  );
}

/**
 * Validate every state reference this statement retains or produces (CP-070 B-04f).
 *
 * Called BEFORE the transaction (where statically resolvable) and again inside `BEGIN IMMEDIATE`
 * before the first DML, so a view/trigger, concurrent change, or before-image cannot alter
 * reachability between the check and the write. Throws — the caller rolls back with zero effect.
 *
 * For UPDATE/DELETE the validated set is the RESULTING reference set per affected row: the
 * statement-assigned value where present, otherwise the retained before-image value. That is why
 * an update to a non-reference column still rejects when the row's retained reference is inactive.
 */
function assertStateReferencesActive(
  db: Database,
  policy: MaintenancePolicy,
  /**
   * Affected-row before-image, or `null` for the pre-transaction pass that validates only the
   * statically-resolvable statement-assigned references.
   */
  beforeRows: Record<string, any>[] | null,
  federationDb?: Database | null,
): void {
  const plan = policy.stateRefPlan;
  if (plan.schema.columns.length === 0) return;

  // `transition_counts` observation-time carve-out: a non-endpoint UPDATE or a DELETE governs the
  // already-recorded telemetry row by exact pair identity and asserts nothing about remote
  // endpoints remaining currently active.
  if (plan.schema.observationTimeOnly && policy.stmtType !== 'INSERT' && !plan.changesReferences) {
    return;
  }

  const declaredByColumn = new Map(plan.schema.columns.map(c => [c.column, c]));
  const toValidate: PlannedStateRef[] = [];

  if (beforeRows === null) {
    // Pre-transaction pass: only the statement-assigned references are statically resolvable.
    // Retained before-image references are validated by the in-transaction pass.
    toValidate.push(...plan.statementRefs);
  } else if (policy.stmtType === 'INSERT') {
    toValidate.push(...plan.statementRefs);
  } else {
    // No affected rows → no DML effect → nothing to validate.
    if (beforeRows.length === 0) return;
    for (const row of beforeRows) {
      for (const declared of plan.schema.columns) {
        const assigned = plan.statementRefs.find(r => r.column === declared.column);
        if (assigned) {
          toValidate.push(assigned);
          continue;
        }
        if (!Object.hasOwn(row, declared.column)) {
          ambiguousStateReference(`before-image is missing reference column "${declared.column}"`);
        }
        toValidate.push({
          column: declared.column,
          kind: declared.kind,
          value: exactStateReferenceValue(
            row[declared.column] ?? null,
            declared.kind,
            `before-image reference "${declared.column}"`,
          ),
        });
      }
    }
  }

  for (const ref of toValidate) {
    const declared = declaredByColumn.get(ref.column)!;
    if (ref.value === null) {
      if (declared.nullable) continue;
      inactiveStateReference(ref.column, null, 'NULL for a required state reference');
    }

    if (ref.kind === 'entry_pk') {
      if (typeof ref.value !== 'bigint') {
        ambiguousStateReference(`"${ref.column}" did not preserve an exact state_entries.id`);
      }
      const row = db.query<{ type: string }, [bigint]>(
        'SELECT type FROM state_entries WHERE id = ? LIMIT 1',
      ).get(ref.value);
      if (!row) inactiveStateReference(ref.column, ref.value, 'not an existing state entry');
      if (!isActiveEntryType(row.type)) {
        inactiveStateReference(ref.column, ref.value, 'a retired (inactive) state entry');
      }
    } else if (ref.kind === 'entry_id') {
      const row = db.query<{ type: string }, [string]>(
        'SELECT type FROM state_entries WHERE entry_id = ? LIMIT 1',
      ).get(String(ref.value));
      if (!row) inactiveStateReference(ref.column, ref.value, 'not an existing state entry');
      if (!isActiveEntryType(row.type)) {
        inactiveStateReference(ref.column, ref.value, 'a retired (inactive) state entry');
      }
    } else {
      // Federated endpoint: exact local/registry read-only resolution. `null` covers missing,
      // multiply resolved, inactive, malformed, and unavailable — all fail closed.
      const endpoint = resolveActiveStateEndpoint(db, String(ref.value), federationDb);
      if (!endpoint) {
        inactiveStateReference(
          ref.column,
          ref.value,
          'not resolvable to exactly one active local or federated state entry',
        );
      }
    }
  }
}

/**
 * CP-070 B-04e: a direct `state_entries` maintenance UPDATE validates every complete before-row's
 * raw type BEFORE the caller's mutation or any version/history/audit/counter effect. An inactive
 * target fails the whole operation with no partial write. Maintenance authority is not diagnostic
 * authority — governed `sams_sql mode:'read'` remains the only access to a retired row.
 */
function assertStateEntryTargetsActive(
  policy: MaintenancePolicy,
  beforeRows: Record<string, any>[],
): void {
  if (policy.targetTable !== 'state_entries') return;
  for (const row of beforeRows) {
    if (!Object.hasOwn(row, 'type')) {
      ambiguousStateReference('before-image is missing the state_entries type column');
    }
    if (!isActiveEntryType(row.type)) {
      inactiveStateReference('type', row.entry_id ?? row.id, 'a retired (inactive) state entry');
    }
  }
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

  // CP-070 B-04f remediation: the typed plan and SQLite must observe the same positional values.
  // This applies before table-specific reference planning, including reference-free classifications.
  // Written-column parsing remains first so malformed/implicit INSERT shapes preserve the existing
  // maintenance diagnostic; both checks are pure and complete before any transaction or DML.
  assertMaintenanceValueTokenAlignment(input, stmtType, targetTable);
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

  // CP-070 B-05: `injection_log.icm_transformation` is a retired physical compatibility column.
  // Supported maintenance INSERT/UPDATE of it is prohibited; governed `sams_sql mode:'read'`
  // remains available to diagnose any physically present value. This runs AFTER the fail-closed
  // written-column extraction above — it is a parsed-column decision, never a string match.
  if (targetTable === 'injection_log' && (stmtType === 'INSERT' || stmtType === 'UPDATE')) {
    if (writtenColumns.includes('icm_transformation')) {
      throw new SqlSecurityError(
        '`injection_log.icm_transformation` is a retired physical compatibility column; '
          + 'supported maintenance INSERT/UPDATE of it is prohibited. Governed `sams_sql mode:\'read\'` '
          + 'remains available for diagnosis.',
        'retired_column_write',
      );
    }
  }

  // CP-070 B-04f: exact state-reference plan. Ambiguous columns, expressions, parameter styles,
  // or shapes fail closed here — before any transaction is opened.
  const stateRefPlan = buildStateReferencePlan(input, stmtType, targetTable);

  if (targetTable === 'transition_counts'
      && stmtType !== 'INSERT'
      && !stateRefPlan.changesReferences) {
    assertExactTransitionPairPredicate(input.query);
  }

  return { stmtType, targetTable, writtenColumns, maxRows, stateRefPlan };
}

function extractWhereClause(sql: string): string | null {
  const match = sql.match(/\bWHERE\b\s+(.+)$/is);
  if (!match) return null;
  const where = match[1].trim();
  return where.length > 0 ? where : null;
}

/**
 * The historical transition telemetry exception applies only to one exact recorded pair.
 * Either pair-column order is accepted; OR, extra predicates, broad/count-only predicates,
 * expressions, and missing keys are refused before the observation-time exemption can apply.
 */
function assertExactTransitionPairPredicate(sql: string): void {
  const where = extractWhereClause(sql);
  if (!where) {
    throw new SqlSecurityError(
      'transition_counts non-endpoint UPDATE/DELETE requires an exact from_entry_id + to_entry_id pair predicate.',
      'transition_pair_identity',
    );
  }
  const identifier = '"?(from_entry_id|to_entry_id)"?';
  const value = `(?:\\?|${SQL_STRING_LITERAL_SOURCE})`;
  const match = new RegExp(
    `^\\s*(${identifier})\\s*=\\s*${value}\\s+AND\\s+(${identifier})\\s*=\\s*${value}\\s*$`,
    'i',
  ).exec(where);
  if (!match) {
    throw new SqlSecurityError(
      'transition_counts historical telemetry may be updated/deleted only by an exact two-column pair predicate with no extra conditions.',
      'transition_pair_identity',
    );
  }
  const first = normalizeSqlIdentifier(match[1]);
  const second = normalizeSqlIdentifier(match[3]);
  if (new Set([first, second]).size !== 2
      || ![first, second].includes('from_entry_id')
      || ![first, second].includes('to_entry_id')) {
    throw new SqlSecurityError(
      'transition_counts historical telemetry predicate must identify both from_entry_id and to_entry_id exactly once.',
      'transition_pair_identity',
    );
  }
}

function whereParamsForUpdate(sql: string, params: SqlParam[]): SqlParam[] {
  if (/\?\d+/.test(stripSingleQuotedStrings(sql))) return params;
  const setClause = extractUpdateSetClause(sql);
  return params.slice(countPlaceholders(setClause));
}

interface CapturedMaintenanceBeforeImage {
  /** Original full rows retained for history/tool-write audit compatibility. */
  rows: Record<string, any>[];
  /** Reference-only projection whose INTEGER identities were CAST to exact decimal TEXT. */
  exactReferenceRows: Record<string, string | null>[];
  /** Canonical decimal `state_entries.id` for direct state-entry maintenance targets. */
  exactTargetIds: Array<string | null>;
  /** SQLite storage classes for each audited written column, parallel to `rows`. */
  writtenStorageClasses: Record<string, string>[];
}

interface ExactColumnProjection {
  column: string;
  typeAlias: string;
  textAlias: string;
}

function exactAuditInteger(decimal: string, detail: string): number | bigint {
  const exact = exactSignedInt64Reference(decimal, detail);
  const safeMin = BigInt(Number.MIN_SAFE_INTEGER);
  const safeMax = BigInt(Number.MAX_SAFE_INTEGER);
  return exact >= safeMin && exact <= safeMax ? Number(exact) : exact;
}

/**
 * Build one projection set that protects every integer identity the maintenance audit consumes:
 * declared state references, the direct state_entries target/lineage IDs, and all written values.
 * Normal low-value rows keep their historical JS-number shape; only unsafe integers become bigint.
 */
function exactColumnsForMaintenanceCapture(policy: MaintenancePolicy): ExactColumnProjection[] {
  const columns = new Set(policy.stateRefPlan.schema.columns.map(ref => ref.column));
  for (const column of policy.writtenColumns) columns.add(column);
  if (policy.targetTable === 'state_entries') {
    columns.add('id');
    columns.add('supersedes_id');
  }
  return [...columns].map((column, index) => ({
    column,
    typeAlias: `__sams_exact_type_${index}`,
    textAlias: `__sams_exact_text_${index}`,
  }));
}

function materializeExactMaintenanceRows(
  captured: Record<string, any>[],
  policy: MaintenancePolicy,
  projections: ExactColumnProjection[],
): CapturedMaintenanceBeforeImage {
  const byColumn = new Map(projections.map(projection => [projection.column, projection]));
  const rows = captured.map((row, rowIndex) => {
    const copy = { ...row };
    for (const projection of projections) {
      const storageClass = String(row[projection.typeAlias]);
      const exactText = row[projection.textAlias] as string | null;
      if (storageClass === 'integer' && exactText !== null) {
        copy[projection.column] = exactAuditInteger(
          exactText,
          `captured ${policy.targetTable}.${projection.column} row ${rowIndex}`,
        );
      }
      delete copy[projection.typeAlias];
      delete copy[projection.textAlias];
    }
    return copy;
  });
  const exactReferenceRows = captured.map(row => Object.fromEntries(
    policy.stateRefPlan.schema.columns.map(ref => {
      const projection = byColumn.get(ref.column)!;
      return [ref.column, row[projection.textAlias] ?? null];
    }),
  ) as Record<string, string | null>);
  const targetProjection = policy.targetTable === 'state_entries' ? byColumn.get('id') : undefined;
  const exactTargetIds = captured.map(row =>
    targetProjection ? (row[targetProjection.textAlias] ?? null) as string | null : null,
  );
  const writtenStorageClasses = captured.map(row => Object.fromEntries(
    policy.writtenColumns.map(column => {
      const projection = byColumn.get(column)!;
      return [column, String(row[projection.typeAlias])];
    }),
  ) as Record<string, string>);
  return { rows, exactReferenceRows, exactTargetIds, writtenStorageClasses };
}

function exactProjectionSql(projections: ExactColumnProjection[]): string {
  if (projections.length === 0) return '';
  return ', ' + projections.flatMap(({ column, typeAlias, textAlias }) => [
    `typeof("${column}") AS "${typeAlias}"`,
    `CASE WHEN "${column}" IS NULL THEN NULL ELSE CAST("${column}" AS TEXT) END AS "${textAlias}"`,
  ]).join(', ');
}

function captureBeforeImage(
  db: Database,
  input: MaintenanceSqlInput,
  policy: MaintenancePolicy,
): CapturedMaintenanceBeforeImage {
  if (policy.stmtType === 'INSERT') {
    return { rows: [], exactReferenceRows: [], exactTargetIds: [], writtenStorageClasses: [] };
  }
  const where = extractWhereClause(input.query);
  const whereParams = policy.stmtType === 'UPDATE'
    ? whereParamsForUpdate(input.query, input.params ?? [])
    : (input.params ?? []);
  const projections = exactColumnsForMaintenanceCapture(policy);
  const sql = `SELECT *${exactProjectionSql(projections)} FROM "${policy.targetTable}"${where ? ` WHERE ${where}` : ''} LIMIT ?`;
  const captured = db.query<Record<string, any>, any[]>(sql).all(...whereParams, policy.maxRows + 1);
  return materializeExactMaintenanceRows(captured, policy, projections);
}

function stringifyFieldValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'object') return serializeJsonForAudit(value);
  return String(value);
}

function readLastInsertRowIdText(db: Database): string | null {
  const row = db.query<{ id: string }, []>(
    'SELECT CAST(last_insert_rowid() AS TEXT) AS id',
  ).get();
  if (!row) return null;
  return exactSignedInt64Reference(row.id, 'last_insert_rowid()').toString(10);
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
    serializeSqlParamsForAudit(input.params ?? []),
    rowsAffected,
    serializeJsonForAudit(sideEffects),
  );
  const id = readLastInsertRowIdText(db);
  return id === null ? undefined : `wlog:${id}`;
}

function incrementBackupChangeCounter(db: Database): void {
  db.exec("INSERT OR IGNORE INTO project_meta (key, value) VALUES ('backup_change_counter', '0')");
  db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'");
}

function captureStateEntryAfterImage(
  db: Database,
  policy: MaintenancePolicy,
  ids: bigint[],
): CapturedMaintenanceBeforeImage {
  if (ids.length === 0) {
    return { rows: [], exactReferenceRows: [], exactTargetIds: [], writtenStorageClasses: [] };
  }
  const projections = exactColumnsForMaintenanceCapture(policy);
  const placeholders = ids.map(() => '?').join(',');
  const captured = db.query<Record<string, any>, bigint[]>(
    `SELECT *${exactProjectionSql(projections)} FROM state_entries WHERE id IN (${placeholders})`,
  ).all(...ids);
  return materializeExactMaintenanceRows(captured, policy, projections);
}

function exactAuditValuesEqual(
  before: unknown,
  after: unknown,
  beforeStorageClass: string,
  afterStorageClass: string,
): boolean {
  if (beforeStorageClass !== afterStorageClass) return false;
  if (beforeStorageClass === 'null') return true;
  if (beforeStorageClass === 'real') return Object.is(before, after);
  if (beforeStorageClass === 'blob') {
    return serializeJsonForAudit(before) === serializeJsonForAudit(after);
  }
  return String(before) === String(after);
}

function nextStateHistorySequence(db: Database, stateEntryId: bigint): bigint {
  const row = db.query<{ seq: string | null }, [bigint]>(
    'SELECT CAST(MAX(sequence_number) AS TEXT) AS seq FROM state_history WHERE state_entry_id = ?',
  ).get(stateEntryId);
  if (row?.seq === null || row?.seq === undefined) return 1n;
  const current = exactSignedInt64Reference(row.seq, 'state_history MAX(sequence_number)');
  if (current >= SQLITE_INT64_MAX) {
    throw new SqlSecurityError(
      `state_history sequence_number for state entry ${stateEntryId.toString(10)} is already at SQLite's signed 64-bit maximum; maintenance audit cannot allocate the next sequence safely.`,
      'history_sequence_overflow',
    );
  }
  return current + 1n;
}

function appendStateEntryMaintenanceAudit(
  db: Database,
  input: MaintenanceSqlInput,
  policy: MaintenancePolicy,
  sessionContext: SessionContext | null | undefined,
  beforeImage: CapturedMaintenanceBeforeImage,
): number {
  const beforeRows = beforeImage.rows;
  if (policy.targetTable !== 'state_entries' || policy.stmtType !== 'UPDATE' || beforeRows.length === 0) {
    return 0;
  }

  const ids = beforeImage.exactTargetIds.map((id, index) => {
    if (id === null) {
      throw new SqlSecurityError(
        `Direct state_entries before-image row ${index} did not preserve an exact target id.`,
        'ambiguous_state_reference',
      );
    }
    return exactSignedInt64Reference(id, `state_entries before-image target row ${index}`);
  });
  const placeholders = ids.map(() => '?').join(',');
  db.prepare(`UPDATE state_entries SET version = version + 1, modified_at = datetime('now') WHERE id IN (${placeholders})`).run(...ids);
  const afterImage = captureStateEntryAfterImage(db, policy, ids);
  // CP-stm-091 C6: one timestamp for the write's rows, read after its last state statement.
  const at = journalTimestamp(db);
  // CP-stm-091 C6: setting invalid_at fires state_entries_archive_on_supersede, which demotes priority to ARCHIVE.
  // Compare the union of written and trigger columns, so a statement writing both journals priority once.
  const compareColumns = policy.writtenColumns.includes('invalid_at') && !policy.writtenColumns.includes('injection_priority')
    ? [...policy.writtenColumns, 'injection_priority']
    : policy.writtenColumns;
  const afterById = new Map(afterImage.exactTargetIds.map((id, index) => [
    id,
    {
      row: afterImage.rows[index],
      storageClasses: afterImage.writtenStorageClasses[index],
    },
  ]));
  const actorType = sessionContext ? 'agent' : 'system';
  const actorId = sessionContext?.agent_name ?? 'unknown';
  const sessionId = sessionContext?.session_id ?? null;
  const historyInsert = db.prepare(`
    INSERT INTO state_history (
      state_entry_id, sequence_number, field_changed, old_value, new_value,
      change_reason, actor_type, actor_id, session_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const auditInsert = db.prepare(`
    INSERT INTO write_audit_log (
      action, target_state_entry_id, decision_reason,
      actor_type, actor_id, session_id, processing_tier
    ) VALUES ('UPDATE', ?, ?, ?, ?, ?, 'rule_based')
  `);
  let historyRows = 0;
  for (let index = 0; index < beforeRows.length; index += 1) {
    const before = beforeRows[index];
    const idText = beforeImage.exactTargetIds[index];
    if (idText === null) {
      throw new SqlSecurityError(
        `Direct state_entries before-image row ${index} lost its exact target identity before audit.`,
        'ambiguous_state_reference',
      );
    }
    const id = exactSignedInt64Reference(idText, `state_entries audit target row ${index}`);
    const afterRecord = afterById.get(idText);
    if (!afterRecord) {
      throw new SqlSecurityError(
        `Direct state_entries target ${idText} disappeared before its required maintenance audit evidence was captured.`,
        'maintenance_audit_target_missing',
      );
    }
    const beforeStorageClasses = beforeImage.writtenStorageClasses[index];
    const changes = compareColumns.flatMap(col => {
      const oldValue = before[col] ?? null;
      const newValue = afterRecord.row[col] ?? null;
      const unchanged = policy.writtenColumns.includes(col)
        ? exactAuditValuesEqual(oldValue, newValue, beforeStorageClasses[col], afterRecord.storageClasses[col])
        // A trigger-made column is compared as text; both images are full SELECT * rows.
        : (oldValue === null ? null : String(oldValue)) === (newValue === null ? null : String(newValue));
      if (unchanged) return [];
      return [{ col, oldValue, newValue }];
    });
    let seq = changes.length > 0 ? nextStateHistorySequence(db, id) : 1n;
    if (changes.length > 0) {
      const finalSequence = seq + BigInt(changes.length - 1);
      if (finalSequence > SQLITE_INT64_MAX) {
        throw new SqlSecurityError(
          `Recording ${changes.length} maintenance history rows for state entry ${idText} would exceed SQLite's signed 64-bit sequence_number maximum.`,
          'history_sequence_overflow',
        );
      }
    }
    // CP-stm-104: one maintenance statement's rows for one entry are one write.
    const writeRows: Array<number | bigint> = [];
    for (let changeIndex = 0; changeIndex < changes.length; changeIndex += 1) {
      const { col, oldValue, newValue } = changes[changeIndex];
      const sequenceNumber = seq + BigInt(changeIndex);
      const inserted = historyInsert.run(
        id,
        sequenceNumber,
        col,
        oldValue === null ? null : stringifyFieldValue(oldValue),
        stringifyFieldValue(newValue),
        `[MAINTENANCE_EDIT] ${input.reason}`,
        actorType,
        actorId,
        sessionId,
        at,
      );
      writeRows.push(inserted.lastInsertRowid);
      historyRows += 1;
    }
    stampWriteId(db, writeRows);
    auditInsert.run(id, `[MAINTENANCE_EDIT] ${input.reason}`, actorType, actorId, sessionId);
  }
  return historyRows;
}

/**
 * CP-stm-091 C6b: a maintenance INSERT into base validation_findings fires trg_validation_confidence_reduce on its
 * referenced current entry. Maintenance admits one explicit VALUES tuple, so there is zero or one target, taken
 * with exact int64 identity from the validated state-reference plan.
 */
function maintenanceValidationTargets(policy: MaintenancePolicy): bigint[] {
  if (policy.targetTable !== 'validation_findings' || policy.stmtType !== 'INSERT') return [];
  const targets = new Map<string, bigint>();
  for (const ref of policy.stateRefPlan.statementRefs) {
    if (ref.column !== 'state_entry_id' || ref.value === null) continue;
    const id = typeof ref.value === 'bigint' ? ref.value : exactSignedInt64Reference(ref.value, 'validation_findings.state_entry_id');
    targets.set(id.toString(10), id);
  }
  return [...targets.values()];
}

/** Journal what the validation trigger changed on each captured target; returns the history rows written. */
function journalMaintenanceValidationTargets(
  db: Database,
  input: MaintenanceSqlInput,
  sessionContext: SessionContext | null | undefined,
  captured: Array<{ id: bigint; before: JournalImage | null }>,
): number {
  if (captured.length === 0) return 0;
  const at = journalTimestamp(db);
  let rows = 0;
  for (const { id, before } of captured) {
    const after = readJournalImage(db, id);
    if (!before || !after) continue;
    rows += journalImageChanges(db, {
      stateEntryId: id, before, after, at,
      reason: `[MAINTENANCE_EDIT] ${input.reason}`,
      actorType: sessionContext ? 'agent' : 'system',
      actorId: sessionContext?.agent_name ?? 'unknown',
      sessionId: sessionContext?.session_id ?? null,
    }).length;
  }
  return rows;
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
    director: { session_id: input.on_behalf_of_session_id ?? null,
      actor_type: input.on_behalf_of_actor_type ?? null, actor_id: input.on_behalf_of_actor_id ?? null },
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

/** SQLite execution faults are business errors; programming/operational faults still propagate. */
function sqliteExecutionMessage(error: unknown): string {
  // Bun 1.3.14 reports a native bind-arity failure as plain Error, not SQLiteError.
  // Match that exact driver message; unrelated application/operational errors still propagate.
  if (!(error instanceof Error) || (error.name !== 'SQLiteError'
    && !(error.name === 'Error' && /^SQLite query expected \d+ values, received \d+$/.test(error.message)))) throw error;
  return error.message;
}

/**
 * Execute a CP-052 maintenance SQL statement (sams_sql mode:'maintenance'), after the plugin handler's permission check.
 * Shares sams_sql validation primitives, then applies the maintenance-mode A/B/C policy.
 */
export function executeMaintenanceSQL(
  db: Database,
  rawInput: MaintenanceSqlInput,
  sessionContext?: SessionContext | null,
  federationDb?: Database | null,  // CP-070 B-04f: federation-aware transition endpoint resolution
): { rows: any[]; columns: string[]; row_count: number; write_audit_id?: string; maintenance_notice: string } {
  // Detach and validate the exact primitive values that will be executed and audited. In particular,
  // preserve signed-int64 bigint bindings and reject out-of-range values before policy or DML.
  const input: MaintenanceSqlInput = {
    ...rawInput,
  };
  if ('project' in input && input.project !== undefined) {
    throw new ValidationError("project cannot be used with sams_sql mode:'maintenance'; corrections stay local", 'project');
  }
  input.params = validateOrdinaryWriteParams(input.params ?? []);
  const params = input.params ?? [];
  const policy = validateMaintenancePolicy(input);
  let beforeRows: Record<string, any>[] = [];
  let beforeImage: CapturedMaintenanceBeforeImage = {
    rows: [],
    exactReferenceRows: [],
    exactTargetIds: [],
    writtenStorageClasses: [],
  };

  // CP-070 B-04f: validate every statically-resolvable state reference BEFORE opening the
  // transaction, so an inactive or unresolvable reference costs no lock and no side effect.
  assertStateReferencesActive(db, policy, null, federationDb);

  let inTransaction = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    beforeImage = captureBeforeImage(db, input, policy);
    beforeRows = beforeImage.rows;
    // CP-070 B-04e/B-04f: revalidate INSIDE the write transaction and BEFORE the first DML, so a
    // view/trigger, concurrent change, or before-image cannot alter reachability between the
    // pre-transaction check and the write. Any failure throws and rolls back with zero effect.
    assertStateEntryTargetsActive(policy, beforeRows);
    assertStateReferencesActive(db, policy, beforeImage.exactReferenceRows, federationDb);
    // CP-stm-091 C6b: images of a validation INSERT's target, after revalidation and before the trigger-bearing DML.
    const validationTargets = maintenanceValidationTargets(policy)
      .map(id => ({ id, before: readJournalImage(db, id) }));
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
    // On Bun 1.3.14 and 1.4.2, bun:sqlite's `.run().changes` includes trigger side-effects (Bun 1.4.4 counts
    // only the statement's own rows, and none for an INSTEAD OF view insert), so a single logical edit can report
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

    const historyRows = appendStateEntryMaintenanceAudit(db, input, policy, sessionContext, beforeImage)
      + journalMaintenanceValidationTargets(db, input, sessionContext, validationTargets);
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
    throw new SqlExecutionError(`Maintenance query execution failed: ${sqliteExecutionMessage(err)}`);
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
  const id = readLastInsertRowIdText(db);
  return id === null ? undefined : `wlog:${id}`;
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
    throw new SqlExecutionError(`Migration manifest INSERT failed: ${sqliteExecutionMessage(error)}`);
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
    throw new SqlExecutionError(`project_meta UPDATE failed: ${sqliteExecutionMessage(error)}`);
  }
}

/**
 * Execute a typed `validation_findings_api` INSERT (CP-070 B-04f step 4).
 *
 * The target is asserted active before the transaction, then re-selected and revalidated INSIDE
 * `BEGIN IMMEDIATE` before the view INSERT can fire `trg_validation_findings_api_insert` →
 * `trg_validation_confidence_reduce`, the audit log, or any state mutation. A failure rolls back
 * with zero base-table, trigger, audit, or counter effect.
 */
function executeValidationFindingInsert(
  db: Database,
  plan: ValidationFindingInsertPlan,
  request: SqlInput,
  sessionContext: SessionContext | null | undefined,
): { rows: any[]; columns: string[]; row_count: number; write_audit_id?: string } {
  // Pre-transaction: fail closed without taking a write lock.
  assertValidationFindingTargetActive(db, plan.entryId);

  let inTransaction = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    // Re-select the SAME id inside the transaction before the trigger chain can run.
    assertValidationFindingTargetActive(db, plan.entryId);
    // CP-stm-091 C5: the target's journaled fields before and after the view INSERT, whose trigger chain
    // (trg_validation_confidence_reduce) halves confidence for a critical/high finding.
    // The internal ID is read as exact decimal text and kept as a bigint: an accepted signed-int64 ID above
    // Number.MAX_SAFE_INTEGER would otherwise round to a neighbour and journal (or skip) the wrong row.
    const target = db.query<{ id: string }, [string]>('SELECT CAST(id AS TEXT) AS id FROM state_entries WHERE entry_id = ? LIMIT 1').get(plan.entryId)!;
    const targetId = BigInt(target.id);
    const before = readJournalImage(db, targetId);
    if (!before) throw new Error(`validation finding target ${plan.entryId} has no journal image`);

    // The logical count: one finding written, or none. The statement is one VALUES tuple, and the INSTEAD OF
    // trigger's only write is that finding's INSERT, so SQLite's total_changes() advances exactly when a finding
    // is written (or replaces another) and stays put when OR IGNORE skips it. The driver's `changes` cannot be
    // used: SQLite counts no rows for an INSERT on a view that an INSTEAD OF trigger carries out, which Bun 1.4.4
    // reports as 0, while Bun 1.3.14 and 1.4.2 reported a total_changes() difference that also counted the
    // confidence reduction's write (2 or more for a high-severity finding). Comparing before and after, rather
    // than reading row IDs, holds for any rowid, including those beyond JavaScript's exact integers.
    const changesBefore = db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n;
    db.prepare(request.query).run(...(request.params ?? []));
    const inserted = db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n === changesBefore ? 0 : 1;
    const after = readJournalImage(db, targetId);
    if (!after) throw new Error(`validation finding target ${plan.entryId} has no journal image after the INSERT`);
    const finding = db.query<{ severity: string }, [bigint]>(
      'SELECT severity FROM validation_findings WHERE state_entry_id = ? ORDER BY id DESC LIMIT 1',
    ).get(targetId);
    journalImageChanges(db, {
      stateEntryId: targetId, before, after, at: journalTimestamp(db),
      reason: `[VALIDATION_FINDING] severity ${finding?.severity ?? 'unknown'}`,
      actorType: sessionContext ? 'agent' : 'system',
      actorId: sessionContext?.agent_name ?? 'unknown',
      sessionId: sessionContext?.session_id ?? null,
    });
    const auditId = insertOrdinaryToolWriteLog(
      db,
      plan.audit,
      sessionContext,
      'INSERT',
      'validation_findings_api',
      inserted,
    );
    db.exec('COMMIT');
    inTransaction = false;
    return { rows: [], columns: [], row_count: inserted, write_audit_id: auditId };
  } catch (error) {
    if (inTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* preserve the original error */ }
    }
    if (error instanceof SqlSecurityError) throw error;
    throw new SqlExecutionError(`validation_findings_api INSERT failed: ${sqliteExecutionMessage(error)}`);
  }
}

/**
 * Execute SQL against SAMS with governed write access (§5.1, 5-layer security).
 *
 * Read mode: uses readonly connection (Layer 1+2)
 * Write mode: validates, then executes on governed write connection (Layer 3)
 * Both: elapsed-time monitoring (not interruption) + row limits (Layer 5)
 *
 * CP-019: target='federation' routes to federation.db with registry write governance.
 */
export function executeSamsSQL(
  db: Database,           // Governed write connection (for write mode, project)
  readonlyDb: Database,   // Readonly connection (for read mode, Layer 1+2)
  input: SqlInput,
  sessionContext?: SessionContext | null,
  federationDb?: Database | null,  // Federation connection (CP-019)
  federationReadDb?: Database | null,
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
  // retained MCP tool-definition scaffold's sams_sql definition (plugin/mcp-bridge.ts), whose
  // in-process handler calls executeSamsSQL directly with NO ctx.ask. That scaffold definition
  // stays intentionally read/write-only; no MCP transport is implemented or deployed, and the
  // deployed OpenCode plugin does not expose it.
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
      if (!federationReadDb) throw new SqlSecurityError('Read-only federation connection is unavailable; federation writes are unaffected.', 'federation_read_unavailable');
      let stmt: ReturnType<Database['prepare']> | undefined;
      try {
        stmt = federationReadDb.prepare(request.query);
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
        throw new SqlExecutionError(`Federation query execution failed: ${sqliteExecutionMessage(err)}`);
      } finally {
        stmt?.finalize();
      }
    } else {
      // CP-stm-094 A6: in the rare state with no confirmed own registration, EVERY federation-
      // target write is refused with FEDERATION_REGISTRATION_REQUIRED — no inspection of values.
      // With an active own-ID/path row (including a deferred refresh) writes proceed unchanged.
      requireOwnFederationBinding(federationDb, 'Federation-target sams_sql write');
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

        const lastId = readLastInsertRowIdText(db);

        return {
          rows: [],
          columns: [],
          row_count: result.changes,
          write_audit_id: lastId === null ? undefined : `wlog:${lastId}`,
        };
      } catch (err) {
        if (err instanceof SqlSecurityError) throw err;
        throw new SqlExecutionError(`Federation write query execution failed: ${sqliteExecutionMessage(err)}`);
      }
    }
  }

  // ── Project target (existing behavior) ──────────────────
  if (mode === 'read') {
    let remoteDb: Database | undefined;
    if (request.project !== undefined) {
      const project = resolveRegisteredReadProject(federationDb, request.project);
      remoteDb = openRegisteredReadDb(project, federationDb);
      try {
        const uuid = remoteDb.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'project_uuid'").get()?.value;
        if (uuid !== project.id) throw new ValidationError(`Project identity mismatch: registry ${project.id}, opened ${uuid ?? 'missing'}`, 'project');
      } catch (error) { remoteDb.close(); throw error; }
    }
    // Layer 1+2: Execute on readonly connection
    let stmt: ReturnType<Database['prepare']> | undefined;
    try {
      stmt = (remoteDb ?? readonlyDb).prepare(request.query);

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
      throw new SqlExecutionError(`Query execution failed: ${sqliteExecutionMessage(err)}`);
    } finally {
      // Finalize even a partially consumed iterator before releasing the transient connection.
      try { stmt?.finalize(); } finally { remoteDb?.close(); }
    }
  } else {
    // Write mode — execute on governed write connection
    if (validationPlan.kind === 'project_meta_migration_manifest_insert') {
      return executeMigrationManifestInsert(db, validationPlan, sessionContext);
    }
    if (validationPlan.kind === 'project_meta_update') {
      return executeProjectMetaUpdate(db, validationPlan, sessionContext);
    }
    if (validationPlan.kind === 'validation_findings_api_insert') {
      return executeValidationFindingInsert(db, validationPlan, request, sessionContext);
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
      // CP-stm-126: session_agents is no longer an ordinary write table; sams_assessment owns its FK refusal.
      const message = sqliteExecutionMessage(err);
      throw new SqlExecutionError(`Write query execution failed: ${message}`);
    }
  }
}
