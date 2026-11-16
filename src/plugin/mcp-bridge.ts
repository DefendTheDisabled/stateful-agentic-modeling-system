/**
 * Transport-neutral SAMS tool-definition scaffold for a future cross-harness MCP interface.
 *
 * This module builds JSON Schemas and in-process handlers over SAMS Core. It implements no
 * MCP transport, server process, package entrypoint, or deployment, and the deployed OpenCode
 * plugin does not construct or expose this scaffold. Future transport work may reuse it.
 */

import { Database } from 'bun:sqlite';
import type {
  EmbeddingProvider,
  WriteInput, WriteOutput,
  UpdateInput, UpdateOutput,
  SupersedeInput, SupersedeOutput,
  MergeInput, MergeOutput,
  SearchInput, SearchOutput,
  GetStateInput,
  GetContextInput, GetContextOutput,
  SqlInput,
  RateRetrievalInput, RateRetrievalOutput,
  SessionContext,
} from '../types.js';
// CP-070 B-02: published JSON Schema does NOT validate a direct handler call, so the four
// state-write handlers validate explicit `type` values at runtime before casting into core.
import { assertActiveEntryType } from '../types.js';
// CP-stm-111 §8.1: the file_category enum is the DDL's five categories, taken from the one typed list.
import { FILE_CATEGORIES } from '../types.js';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../write/tools.js';
import { randomUUID } from 'node:crypto';
import { hybridSearch, searchOffset, type EntryPresentationFacts, type OwlSinkOut, type SearchCallObservation, type StateSearchPage } from '../read/search.js';
import { owlRenderingOf, presentSearchPage, type SearchPage } from './search-page.js';
import { presentFileSearchPage } from './file-search-page.js';
import { FILE_SEARCH_DESCRIPTION, FILE_SEARCH_PATH_PATTERN_DESCRIPTION, FILE_SEARCH_SECTION_HEADING_DESCRIPTION } from './read-output-text.js';
import { readFullTextThreshold, readOutputBudget } from './read-output.js';
import { presentSessionSearch } from './session-search-page.js';
import { SEARCH_RANKING_FAMILY, SESSION_SEARCH_MAX_RESULTS } from '../constants.js';
import {
  recordSearchObservation, recordFetchObservation, recordFileSearchObservation, fileSearchObservationProcessCounters,
  readObservationWatermark, observationErrorCode, observeNonfatally, owlDeliveryOf, searchTiming, type ObservationSite,
} from './search-observations.js';
import { fileSearchRegime } from './file-search-regime.js';
import { FILE_SEARCH_MAX_RESULTS } from '../constants.js';
import type { FileSearchOutput, FileSearchParams } from '../types.js';
import { getState, executeSamsSQL } from '../read/tools.js';
import { citedCurrencyNoteClauses } from '../read/cited-currency.js';
import { withSemanticUnavailable, meaningCue } from '../embedding/visibility.js';
import { rateRetrieval } from '../read/feedback.js';
import { logMode3Retrievals, CREATION_SUMMARY_DESCRIPTION, UPDATE_SUMMARY_DESCRIPTION, ENTRY_ID_DESCRIPTION,
  SUPERSEDE_DESCRIPTION, WRITE_DESCRIPTION, SKIP_AUDN_DESCRIPTION, SQL_PROJECT_DESCRIPTION,
  UPDATE_VALID_AT_DESCRIPTION, SUCCESSOR_VALID_AT_DESCRIPTION, GET_STATE_CORE_DESCRIPTION,
  SEARCH_RANKING_DESCRIPTION, SEARCH_LABEL_DESCRIPTION,
  CONTENT_DESCRIPTION, NEW_CONTENT_DESCRIPTION, UPDATE_CONTENT_EDITS_DESCRIPTION, SUPERSEDE_CONTENT_EDITS_DESCRIPTION,
  SUPERSEDE_VERSION_DESCRIPTION, EDIT_OP_DESCRIPTION, EDIT_OLD_TEXT_DESCRIPTION, EDIT_NEW_TEXT_DESCRIPTION,
  EDIT_ANCHOR_DESCRIPTION, EDIT_TEXT_DESCRIPTION, SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION,
  MERGE_DIFFERENT_SUBJECT_DESCRIPTION, RATE_DESCRIPTION,
  WRITE_LINKS_DESCRIPTION, UPDATE_LINKS_DESCRIPTION, SUPERSEDE_LINKS_DESCRIPTION, SUPERSEDE_LINKS_CHANGE_DESCRIPTION,
  AS_ON_SUPERSEDE_DESCRIPTION, LINKS_DESCRIPTION, LINKS_ARGS, SEARCH_LINKS_CLAUSE } from './tools.js';
import { followLinks, type LinksQuery } from '../read/navigation.js';
import { getContext } from '../injection/pipeline.js';
import { executeFileSearchAsync, type FileRequestSpace } from '../files/search.js';
import {
  resolveProjectFilter,
  buildSessionListScope,
  sessionList,
  sessionRead,
  sessionSearch,
  sessionSearchWithProject,
  sessionSearchOffset,
  sessionInfo,
} from '../session/session-access.js';
import { ProjectLabeler, type SessionOwnership } from '../session/session-directory.js';
import { listOwnershipSource, type FederationRuntime } from './federation-selection.js';
import type {
  SessionListParams,
  SessionReadParams,
  SessionSearchParams,
  SessionInfoParams,
} from '../types.js';
import type { SamsConfig } from './config.js';
import { annotateStale } from './liveness.js';
import type { SessionPipelineState } from './liveness.js';

// ─── Types ───────────────────────────────────────────────────

/** MCP tool definition shape */
export interface MCPToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (params: Record<string, unknown>) => Promise<unknown>;
}

/** Dependencies for MCP bridge */
export interface MCPBridgeDeps {
  db: Database;
  readDb: Database;
  embeddingProvider: EmbeddingProvider | null;
  sessionContext?: SessionContext;
  federationDb?: Database | null;
  federationReadDb?: Database | null;
  projectId?: string;
  /** Whether sqlite-vec extension is available (gates vec0 search) */
  vecAvailable?: boolean;
  /** Read-only OpenCode session database (CP-037 C-11) */
  sessionDb?: Database | null;
  /** Filesystem path of the current project (CP-037 C-11) */
  projectPath?: string;
  /**
   * CP-050: Resolved in-memory config — runtime authority for search/file/session limits
   * and decay. Optional (forward-consistency only): the MCP bridge has no live construction
   * site in sams/src today. Whatever future caller constructs the bridge should pass it.
   */
  resolvedConfig?: SamsConfig;
  /**
   * S3 (OPTIONAL — by-reference): V1/V2 liveness signal for session_* degradation
   * annotation. Forward-consistency only — the bridge has no live construction site
   * in sams/src today. annotateStale() is a no-op when omitted.
   */
  sessionPipeline?: SessionPipelineState | null;
  /**
   * CP-stm-094 E4 (audit M-E4), forward-consistency like the two above: the running project's
   * session-ownership object and live federation facts, so a future caller's `session_list`
   * takes the indexer's tenure decision instead of re-inferring it from handle presence.
   */
  sessionOwnership?: SessionOwnership | null;
  federation?: FederationRuntime;
}

// ─── Tool Registration ──────────────────────────────────────

/**
 * CP-stm-096 §5.7: one content edit, equal in meaning to the native CONTENT_EDIT_ITEM. No additionalProperties
 * keyword: JSON Schema's default already permits extra keys, which core names.
 */
const CONTENT_EDIT_ITEM_SCHEMA = { type: 'object', required: ['op'], properties: {
  op: { type: 'string', enum: ['replace', 'insert_after', 'insert_before', 'append'], description: EDIT_OP_DESCRIPTION },
  old_text: { type: 'string', description: EDIT_OLD_TEXT_DESCRIPTION }, new_text: { type: 'string', description: EDIT_NEW_TEXT_DESCRIPTION },
  anchor: { type: 'string', description: EDIT_ANCHOR_DESCRIPTION }, text: { type: 'string', description: EDIT_TEXT_DESCRIPTION } } };

/**
 * CP-stm-128 C3/C9: the link item schemas, equal in meaning to the native LINK_ITEM, LINK_REMOVE_ITEM and LINKS_CHANGE.
 * No additionalProperties keyword, as above: extra keys reach core, which names them.
 */
const LINK_RELATION_SCHEMA = { type: 'string', enum: ['relies_on', 'conflicts_with'] };
const LINK_ITEM_SCHEMA = { type: 'object', required: ['rel'], properties: {
  rel: LINK_RELATION_SCHEMA, entry: { type: 'string' }, file: { type: 'string' }, citation: { type: 'string' },
  at: { type: 'string' }, quote: { type: 'string' }, checked: { type: 'string' }, note: { type: 'string' } } };
const LINK_REMOVE_ITEM_SCHEMA = { type: 'object', properties: {
  entry: { type: 'string' }, file: { type: 'string' }, citation: { type: 'string' },
  rel: LINK_RELATION_SCHEMA, at: { type: 'string' }, quote: { type: 'string' } } };
const LINKS_CHANGE_SCHEMA = { type: 'object', properties: {
  add: { type: 'array', items: LINK_ITEM_SCHEMA }, remove: { type: 'array', items: LINK_REMOVE_ITEM_SCHEMA } } };

/**
 * Create the transport-neutral SAMS tool-definition set.
 * Published JSON Schemas describe inputs; they do not validate direct handler calls.
 * The four state-write handlers validate explicit type values before casting, and
 * SAMS Core independently enforces operation invariants and resolved DB values.
 */
export function createMCPTools(deps: MCPBridgeDeps): MCPToolDefinition[] {
  const { db, readDb, embeddingProvider, sessionContext, federationDb, projectId, projectPath, vecAvailable, resolvedConfig } = deps;

  /** CP-stm-087 A2: the bridge has session context but no host message ID or agent name (recorded NULL). */
  function bridgeObservationSite(): ObservationSite {
    let ownerProjectUuid = 'local';
    try {
      ownerProjectUuid = db.query<{ value: string }, []>(
        "SELECT value FROM project_meta WHERE key IN ('project_uuid', 'project_id') ORDER BY key = 'project_uuid' DESC LIMIT 1",
      ).get()?.value ?? 'local';
    } catch { /* recorded as 'local' */ }
    return {
      db,
      sessionDb: deps.sessionDb ?? null, ownerProjectUuid,
      executorSessionId: sessionContext?.session_id ?? null, executorMessageId: null, observedAgentId: null, surface: 'mcp_bridge',
    };
  }

  return [
    {
      name: 'sams_write',
      description: WRITE_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['project_state', 'working_model', 'decision', 'constraint', 'agent_state', 'todo', 'observation', 'guide'], description: 'Entry type.' },
          content: { type: 'string', description: 'Entry content.' },
          compact_summary: { type: 'string', description: CREATION_SUMMARY_DESCRIPTION },
          title: { type: 'string', description: 'Entry title.' },
          section: { type: 'string', description: 'Section path.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Tags array.' },
          triggers: { type: 'array', items: { type: 'string' }, description: 'Trigger phrases.' },
          links: { type: 'array', items: LINK_ITEM_SCHEMA, description: WRITE_LINKS_DESCRIPTION },
          confidence: { type: 'number', description: 'Confidence (0-1).' },
          confidence_source: { type: 'string', enum: ['explicit', 'inferred', 'derived', 'bayesian'], description: 'Confidence source.' },
          injection_priority: { type: 'string', enum: ['ALWAYS_LOADED', 'SEARCH_AVAILABLE', 'ARCHIVE'], description: 'Injection priority tier.' },
          subject_type: { type: 'string', enum: ['agent', 'tool', 'subsystem', 'concept', 'external_system'], description: 'Subject type.' },
          subject_id: { type: 'string', description: 'Subject identifier.' },
          epistemic_status: { type: 'string', enum: ['asserted', 'hypothesis', 'verified', 'disputed', 'eliminated', 'superseded'], description: 'Epistemic status.' },
          valid_at: { type: 'string', description: 'Valid-at timestamp.' },
          preserve_until: { type: 'string', description: 'Preserve-until timestamp.' },
          foundational: { type: 'boolean', description: 'Foundational flag.' },
          skip_audn: { type: 'boolean', description: SKIP_AUDN_DESCRIPTION },
          on_behalf_of_session_id: { type: 'string', description: 'Delegation: original session ID.' },
          on_behalf_of_actor_type: { type: 'string', description: 'Optional. Framework role of the directing actor, e.g. principal, partner, associate, assistant, build, plan.' },
          on_behalf_of_actor_id: { type: 'string', description: 'Delegation: original actor ID.' },
          migration_source: {
            type: 'object',
            additionalProperties: true,
            description: 'Optional Markdown migration source. Load `/state-migration` for the closed contract.',
          },
          target_project: { type: 'string', description: 'Cross-project target.' },
          source_entry_id: { type: 'string', description: 'Optional. Records provenance lineage from this new entry back to the named source entry (lineage-preserving split, §7.6.2). Accepts name- or UUID-prefixed entry IDs.' },
        },
        required: ['type', 'content'],
      },
      handler: async (params) => {
        // CP-070 B-02: `type` is required here and validated before casting into core.
        assertActiveEntryType(params.type, 'type');
        return await writeEntry(db, params as unknown as WriteInput, embeddingProvider, sessionContext, federationDb, projectId);
      },
    },
    {
      name: 'sams_update',
      description: 'Update an existing state entry (optimistic locking via version)',
      inputSchema: {
        type: 'object',
        properties: {
          entry_id: { type: 'string', description: ENTRY_ID_DESCRIPTION },
          version: { type: 'number', description: 'Current version for optimistic lock.' },
          valid_at: { type: 'string', description: UPDATE_VALID_AT_DESCRIPTION },
          type: { type: 'string', enum: ['project_state', 'working_model', 'decision', 'constraint', 'agent_state', 'todo', 'observation', 'guide'], description: 'New entry type; re-derives injection priority/foundational unless deliberately pinned.' },
          content: { type: 'string', description: CONTENT_DESCRIPTION },
          content_edits: { type: 'array', items: CONTENT_EDIT_ITEM_SCHEMA, description: UPDATE_CONTENT_EDITS_DESCRIPTION },
          title: { type: 'string', description: 'New title.' },
          section: { type: 'string', description: 'New section.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'New tags.' },
          triggers: { type: 'array', items: { type: 'string' }, description: 'New triggers.' },
          links: { type: 'array', items: LINK_ITEM_SCHEMA, description: UPDATE_LINKS_DESCRIPTION },
          links_change: { ...LINKS_CHANGE_SCHEMA, description: AS_ON_SUPERSEDE_DESCRIPTION },
          subject_type: { type: 'string', enum: ['agent', 'tool', 'subsystem', 'concept', 'external_system'], description: 'Subject type.' },
          subject_id: { type: 'string', description: 'Subject ID.' },
          epistemic_status: { type: 'string', enum: ['asserted', 'hypothesis', 'verified', 'disputed', 'eliminated', 'superseded'], description: 'Epistemic status.' },
          confidence: { type: 'number', description: 'Confidence (0-1).' },
          confidence_source: { type: 'string', enum: ['explicit', 'inferred', 'derived', 'bayesian'], description: 'Confidence source.' },
          foundational: { type: 'boolean', description: 'Foundational flag.' },
          injection_priority: { type: 'string', enum: ['ALWAYS_LOADED', 'SEARCH_AVAILABLE', 'ARCHIVE'], description: 'Injection priority.' },
          preserve_until: { type: 'string', description: 'Preserve-until timestamp.' },
          reason: { type: 'string', description: 'Update reason.' },
          on_behalf_of_session_id: { type: 'string', description: 'Delegation: original session ID.' },
          on_behalf_of_actor_type: { type: 'string', description: 'Optional. Framework role of the directing actor, e.g. principal, partner, associate, assistant, build, plan.' },
          on_behalf_of_actor_id: { type: 'string', description: 'Delegation: original actor ID.' },
          target_project: { type: 'string', description: 'Cross-project target.' },
          compact_summary: { type: 'string', description: UPDATE_SUMMARY_DESCRIPTION },
        },
        required: ['entry_id', 'version'],
      },
      handler: async (params) => {
        // CP-070 B-02: validate an EXPLICIT type when present; core independently validates the
        // resolved DB-derived target and output types.
        if (params.type !== undefined) assertActiveEntryType(params.type, 'type');
        return await updateEntry(db, params as unknown as UpdateInput, embeddingProvider, sessionContext, federationDb);
      },
    },
    {
      name: 'sams_supersede',
      description: SUPERSEDE_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          entry_id: { type: 'string', description: ENTRY_ID_DESCRIPTION },
          new_content: { type: 'string', description: NEW_CONTENT_DESCRIPTION },
          content_edits: { type: 'array', items: CONTENT_EDIT_ITEM_SCHEMA, description: SUPERSEDE_CONTENT_EDITS_DESCRIPTION },
          version: { type: 'number', description: SUPERSEDE_VERSION_DESCRIPTION },
          compact_summary: { type: 'string', description: CREATION_SUMMARY_DESCRIPTION },
          tags: { type: 'array', items: { type: 'string' }, description: "Successor tags; replaces the inherited set. Omit to keep the old entry's tags." },
          triggers: { type: 'array', items: { type: 'string' }, description: "Successor trigger phrases (words that bring the entry up in activation); replaces the inherited set. Omit to keep the old entry's." },
          links: { type: 'array', items: LINK_ITEM_SCHEMA, description: SUPERSEDE_LINKS_DESCRIPTION },
          links_change: { ...LINKS_CHANGE_SCHEMA, description: SUPERSEDE_LINKS_CHANGE_DESCRIPTION },
          valid_at: { type: 'string', description: SUCCESSOR_VALID_AT_DESCRIPTION },
          foundational: { type: 'boolean', description: 'Successor foundational flag; overrides re-derivation.' },
          reason: { type: 'string', description: 'Supersession reason.' },
          type: { type: 'string', enum: ['project_state', 'working_model', 'decision', 'constraint', 'agent_state', 'todo', 'observation', 'guide'], description: 'Successor entry type; re-derives injection priority/foundational unless deliberately pinned.' },
          section: { type: 'string', description: 'New section.' },
          title: { type: 'string', description: "Successor title. Omit to keep the old entry's title; give a new one if the old title states a status that no longer holds." },
          injection_priority: { type: 'string', enum: ['ALWAYS_LOADED', 'SEARCH_AVAILABLE', 'ARCHIVE'], description: 'Explicit successor injection priority; overrides re-derivation.' },
          preserve_until: { type: 'string', description: 'Successor preserve-until timestamp; defaults to inheriting old entry value.' },
          subject_type: { type: 'string', enum: ['agent', 'tool', 'subsystem', 'concept', 'external_system'], description: 'Subject type.' },
          subject_id: { type: 'string', description: 'Subject ID.' },
          epistemic_status: { type: 'string', enum: ['asserted', 'hypothesis', 'verified', 'disputed', 'eliminated', 'superseded'], description: 'Epistemic status.' },
          confidence: { type: 'number', description: 'Confidence (0-1).' },
          confidence_source: { type: 'string', enum: ['explicit', 'inferred', 'derived', 'bayesian'], description: 'Confidence source.' },
          on_behalf_of_session_id: { type: 'string', description: 'Delegation: original session ID.' },
          on_behalf_of_actor_type: { type: 'string', description: 'Optional. Framework role of the directing actor, e.g. principal, partner, associate, assistant, build, plan.' },
          on_behalf_of_actor_id: { type: 'string', description: 'Delegation: original actor ID.' },
          target_project: { type: 'string', description: 'Cross-project target.' },
          different_subject: { type: 'boolean', description: SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION },
        },
        required: ['entry_id', 'reason'],
      },
      handler: async (params) => {
        // CP-070 B-02: validate an EXPLICIT successor type when present; core independently
        // validates the existing source and the resolved successor.
        if (params.type !== undefined) assertActiveEntryType(params.type, 'type');
        return await supersedeEntry(db, params as unknown as SupersedeInput, embeddingProvider, sessionContext, federationDb, projectId);
      },
    },
    {
      name: 'sams_merge',
      description: 'Merge multiple entries into a single synthesized entry',
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Merged content.' },
          compact_summary: { type: 'string', description: CREATION_SUMMARY_DESCRIPTION },
          tags: { type: 'array', items: { type: 'string' }, description: "Merged entry tags; replaces the default union of the sources' tags." },
          triggers: { type: 'array', items: { type: 'string' }, description: "Merged entry trigger phrases; replaces the default union of the sources' triggers." },
          links: { type: 'array', items: LINK_ITEM_SCHEMA, description: AS_ON_SUPERSEDE_DESCRIPTION },
          links_change: { ...LINKS_CHANGE_SCHEMA, description: AS_ON_SUPERSEDE_DESCRIPTION },
          source_entry_ids: { type: 'array', items: { type: 'string' }, minItems: 2, description: "IDs of this project's entries to merge (project-name:number or project-uuid:number)." },
          different_subject: { type: 'boolean', description: MERGE_DIFFERENT_SUBJECT_DESCRIPTION },
          title: { type: 'string', description: 'Merged entry title.' },
          type: { type: 'string', enum: ['project_state', 'working_model', 'decision', 'constraint', 'agent_state', 'todo', 'observation', 'guide'], description: 'Entry type for merged entry.' },
          section: { type: 'string', description: 'Section path.' },
          subject_type: { type: 'string', enum: ['agent', 'tool', 'subsystem', 'concept', 'external_system'], description: 'Subject type.' },
          subject_id: { type: 'string', description: 'Subject ID.' },
          epistemic_status: { type: 'string', enum: ['asserted', 'hypothesis', 'verified', 'disputed', 'eliminated', 'superseded'], description: 'Epistemic status.' },
          on_behalf_of_session_id: { type: 'string', description: 'Delegation: original session ID.' },
          on_behalf_of_actor_type: { type: 'string', description: 'Optional. Framework role of the directing actor, e.g. principal, partner, associate, assistant, build, plan.' },
          on_behalf_of_actor_id: { type: 'string', description: 'Delegation: original actor ID.' },
        },
        required: ['content', 'source_entry_ids'],
      },
      handler: async (params) => {
        // CP-070 B-02: validate an EXPLICIT merged-output type when present; core independently
        // validates every existing source and the resolved output.
        if (params.type !== undefined) assertActiveEntryType(params.type, 'type');
        return await mergeEntries(db, params as unknown as MergeInput, embeddingProvider, sessionContext, federationDb);
      },
    },
    {
      name: 'sams_search',
      description: 'Search and filter state entries. When query is provided: ' + SEARCH_RANKING_DESCRIPTION + ' A query that is exactly one entry ID (name:number or UUID:number) returns that entry alone, including an invalidated entry without include_archived, when the ID resolves unambiguously in this project or in a project the cross-project parameters select and the entry matches the metadata filters; otherwise it is an ordinary search, so confirm the result is the entry you named (its entry_id may use the project\'s UUID). A successful ID lookup returns no entries that cite the ID; to search for them, query the ID with subject or claim terms from the named entry, but those ranked results may be incomplete. ' + SEARCH_LINKS_CLAUSE + ' project_ids (or project_group when project_ids is not given) searches exactly those projects, this project only if named; cross_project alone searches every active project, this one included; cross_project: false keeps the search in this project. Query ranking is selected for the whole request, and results are merged by score; an entry-ID query for this project still returns that entry. Searches that ask for other projects return sources: each project searched and how, and any that could not be searched or were searched only in part; a successful entry-ID lookup returns without sources. sources records what was searched, not what exists: a searched project with no rows on the page may still hold relevant entries beyond the top results. When query is omitted: structured metadata filter returning entries by modified_at DESC. Supports all metadata filters in both modes. Each result carries epistemic_status; an invalidated result also carries invalid_at and, when its current replacement can be determined, superseded_by: the ID of that replacement (absent means none was determined).' + SEARCH_LABEL_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query (natural language or keywords). When omitted, returns entries matching metadata filters ordered by modified_at DESC.' },
          type: { type: 'string', description: 'Filter by entry type.' },
          section: { type: 'string', description: 'Filter by section path.' },
          subject_type: { type: 'string', description: "Filter by subject type (e.g., 'agent', 'tool', 'subsystem')." },
          subject_id: { type: 'string', description: "Filter by subject ID (e.g., 'Associate-Opus', 'sams_search')." },
          epistemic_status: { type: 'array', items: { type: 'string', enum: ['asserted', 'hypothesis', 'verified', 'disputed', 'eliminated', 'superseded'] }, description: 'Filter by epistemic status. Default: all statuses included.' },
          include_archived: { type: 'boolean', default: false },
          since: { type: 'string', description: 'ISO 8601 — only entries modified at or after this time; no offset means UTC.' },
          max_results: { type: 'integer', default: 10, description: 'Maximum results (default from sams.json sams_search_max_results; 10 if unset).' },
          offset: { type: 'integer', default: 0 },
          cross_project: { type: 'boolean', default: false, description: 'Search every active federated project, this one included, unless project_ids or project_group selects projects.' },
          project_group: { type: 'string', description: 'Search this group\'s member projects; this project only if a member. Used only when project_ids is not given.' },
          project_ids: { type: 'array', items: { type: 'string' }, description: 'Search exactly these projects (names or UUIDs); this project only if named. An empty list searches this project only; ignored when cross_project is false.' },
          include_scoring: { type: 'boolean', default: false, description: 'Include per-component scoring breakdown in results.' },
          actor_type: { type: 'string', enum: ['agent', 'user', 'icm', 'system'], description: "Filter by author type (e.g., 'agent', 'system', 'user')." },
          actor_id: { type: 'string', description: "Filter by author identity (e.g., 'Principal-Opus', 'state-manager')." },
          confidence_min: { type: 'number', description: 'Minimum confidence threshold (0.0-1.0). Only entries at or above this confidence returned.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Filter by tags. Returns entries where tags JSON array contains ALL specified tags.' },
        },
        required: [],
      },
      handler: async (params) => {
        // Pass session context for phase-aware importance scoring and decay
        // Read current_phase and project_id from project_meta (same source as injection pipeline)
        const phaseRow = db.query<{ value: string }, [string]>(
          'SELECT value FROM project_meta WHERE key = ?'
        ).get('current_phase');
        const projectRow = db.query<{ value: string }, [string]>(
          'SELECT value FROM project_meta WHERE key = ?'
        ).get('project_id');
        const uuidRow = db.query<{ value: string }, [string]>(
          'SELECT value FROM project_meta WHERE key = ?'
        ).get('project_uuid');
        const searchContext = {
          session_index: sessionContext?.session_index ?? 1,
          current_phase: phaseRow?.value ?? null,
          project_id: projectRow?.value ?? sessionContext?.project_path ?? 'local',
          project_uuid: uuidRow?.value ?? undefined,
        };
        // CP-stm-087 A2: the bridge records the same observation as the native tool, with its own surface.
        // CP-stm-099: the observation ID is drawn first and returned as the page's search_ref.
        const startedAtMs = Date.now();
        const observationId = randomUUID();
        const observation: SearchCallObservation = { family: SEARCH_RANKING_FAMILY, route: null, targets: [] };
        let result: Awaited<ReturnType<typeof hybridSearch>> | null = null;
        let page: SearchPage | null = null;
        // CP-stm-114: the same delivery container the native tool supplies, so both surfaces present and record one page.
        const stateSearchPage: StateSearchPage = {};
        let owlSink: OwlSinkOut | undefined;
        // CP-stm-120 M2: the search's and the page's own time (performance clock); null until measured.
        let searchMs: number | null = null, presentMs: number | null = null;
        try {
          const facts = new Map<string, EntryPresentationFacts>();
          const searchStarted = performance.now();
          result = await hybridSearch(db, params as unknown as SearchInput, embeddingProvider, searchContext, vecAvailable, federationDb,
            resolvedConfig, undefined, undefined, observation, facts, stateSearchPage);
          searchMs = performance.now() - searchStarted;
          owlSink = stateSearchPage.owl;
          // CP-stm-099 §4.4: presentation is inside the search-error path; the same threshold as native calls.
          // OWL captures the selected 8B provider's call loss; the base provider describes nomic.
          const annotated = stateSearchPage.regime?.startsWith('owl') ? result : withSemanticUnavailable(result, embeddingProvider);
          const presentStarted = performance.now();
          page = presentSearchPage(annotated as typeof result & Record<string, unknown>, {
            query: typeof params.query === 'string' ? params.query : '', route: observation.route,
            offset: searchOffset(params as unknown as SearchInput), facts,
            budget: readOutputBudget(resolvedConfig), fullMax: readFullTextThreshold(resolvedConfig),
            searchRef: `${uuidRow?.value ?? projectRow?.value ?? 'local'}/${observationId}`,
            noteClauses: rows => ({ ...citedCurrencyNoteClauses(rows), meaning_cue: meaningCue(annotated) }),
            owl: owlRenderingOf(owlSink, stateSearchPage.laneParents),
          });
          // The bridge returns the page object (the host serializes it); its layout time is the presenter's.
          presentMs = performance.now() - presentStarted;
        } catch (error) {
          recordBridgeSearch(error);
          throw error;
        }
        // CP-030.03: Testing Effect for MCP bridge — log Mode 3 retrievals (the rows the page shows)
        if ((page.returnedRows.length || page.returnedLaneParents?.length) && sessionContext?.session_id) {
          logMode3Retrievals(db, [...page.returnedRows, ...(page.returnedLaneParents ?? []).map(parent => ({ ...parent.row, ...parent.state,
            home: parent.row.project_id === searchContext.project_id ? 'local' as const : 'remote' as const }))], sessionContext.session_id, federationDb);
        }
        recordBridgeSearch(null);
        return page.value;
        function recordBridgeSearch(error: unknown): void {
          // A2 never changes the handler's outcome: the site, the output-size serialization and the payload are all
          // computed inside the nonfatal boundary (gate (g) M1-b); a failure is a counted loss, never a throw.
          observeNonfatally(() => recordSearchObservation(bridgeObservationSite(), {
            args: params, effectiveMaxResults: null, family: observation.family, route: observation.route, targets: observation.targets,
            results: error === null && page ? page.returnedRows : result?.results ?? null, totalMatches: result?.total_matches ?? null,
            text: () => (error === null && page ? JSON.stringify(page.value) : ''), errorCode: error === null ? null : observationErrorCode(error), startedAtMs,
            effectiveOffset: page?.effectiveOffset ?? (observation.route === 'exact_id' ? 0 : searchOffset(params as unknown as SearchInput)),
            presentation: error === null ? page?.facts ?? null : null, observationId,
            regime: observation.regime ?? null,
            regimeReason: observation.regime_reason,
            scopeSpace: observation.scope_space,
            spaceMetadataUnavailable: result?.space_metadata_unavailable,
            owl: error === null && page ? owlDeliveryOf(owlSink, Array.isArray(page.value.results) ? page.value.results : []) : null,
            timing: searchMs === null ? null : searchTiming(searchMs, observation.query_vector_ms, error === null ? presentMs : null),
          }));
        }
      },
    },
    {
      // CP-stm-128 C9: the native sams_links' texts and core. The scaffold returns the whole result; it has no paging.
      name: 'sams_links',
      description: LINKS_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          entry_id: { type: 'string', description: LINKS_ARGS.entry_id },
          target: { type: 'string', description: LINKS_ARGS.target },
          quote: { type: 'string', description: LINKS_ARGS.quote },
          gaps: { type: 'object', properties: { type: { type: 'string' }, section: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } }, problems: { type: 'boolean' } }, description: LINKS_ARGS.gaps },
          depth: { type: 'integer', minimum: 1, maximum: 8, description: LINKS_ARGS.depth },
          check_files: { type: 'boolean', description: LINKS_ARGS.check_files },
          project_ids: { type: 'array', items: { type: 'string' }, description: LINKS_ARGS.project_ids },
          project_group: { type: 'string', description: LINKS_ARGS.project_group },
          cross_project: { type: 'boolean', description: LINKS_ARGS.cross_project },
        },
        required: [],
      },
      handler: async (params) => (await followLinks({ db, projectPath, federationDb }, params as unknown as LinksQuery)).result,
    },
    {
      name: 'sams_get_state',
      description: GET_STATE_CORE_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          entry_ids: { type: 'array', items: { type: 'string' }, description: 'Entry IDs to retrieve.' },
          include_history: { type: 'boolean', description: 'Include version history.' },
          include_lineage: { type: 'boolean', description: 'Include merge lineage.' },
          include_related: { type: 'boolean', description: 'Include related entries.' },
        },
        required: ['entry_ids'],
      },
      handler: async (params) => {
        // CP-stm-087 A2 fetch observation (bridge surface).
        const startedAtMs = Date.now();
        const watermark = readObservationWatermark(db);
        let result: { entries: any[] };
        try {
          result = getState(db, params as unknown as GetStateInput, federationDb);  // CP-029.04
        } catch (error) {
          observeNonfatally(() => recordFetchObservation(bridgeObservationSite(), { args: params, entries: null, watermark, text: '',
            errorCode: observationErrorCode(error), startedAtMs }));
          throw error;
        }
        // CP-030.03: Testing Effect for MCP bridge — log Mode 3 retrievals
        if (result.entries && sessionContext?.session_id) {
          const successful = result.entries.filter(entry => !Object.prototype.hasOwnProperty.call(entry, 'error'));
          logMode3Retrievals(db, successful, sessionContext.session_id, federationDb);
          // CP-stm-090 A-W2: transitions between fetched entries are no longer recorded.
        }
        // Gate (g) M1-b: the output-size serialization runs inside the nonfatal boundary, as a thunk.
        observeNonfatally(() => recordFetchObservation(bridgeObservationSite(), { args: params, entries: result.entries, watermark,
          text: () => JSON.stringify(result), errorCode: null, startedAtMs }));
        return result;
      },
    },
    {
      name: 'sams_get_context',
      description: 'Assemble the session-start snapshot JSON: held model, recent changes and a separate ranked index. Does not register a new agent tool.',
      inputSchema: {
        type: 'object',
        properties: {
          project_id: { type: 'string', description: 'Project identifier' },
          max_tokens: { type: 'integer', description: 'Per-call override of the advisory held-model/recent-changes allotment; the index keeps its separate configured allotment. Not a hard whole-block maximum.' },
          user_prompt: { type: 'string', description: "Message used for the ranked index's opening-match signal" },
          session_id: { type: 'string', description: 'Session ID for start delivery accounting and compatibility boundary metadata' },
          include_archived: { type: 'boolean', description: 'Compatibility input; does not admit ARCHIVE entries to current-entry start selection' },
        },
        required: [],
      },
      handler: async (params) => {
        return await getContext(db, params as unknown as GetContextInput, embeddingProvider ?? undefined, sessionContext, federationDb, resolvedConfig);
      },
    },
    {
      name: 'sams_sql',
      description: 'Execute governed SQL queries against SAMS database. Read mode uses a read-only connection; write mode uses the primary connection with a table allowlist and rejects malformed non-scalar bind values before SQL. Ordinary project_meta writes use a closed single-key value UPDATE grammar, plus one exact insert-once migration_manifest exception; generic project_meta INSERT remains forbidden. Supports federation target for cross-project queries; maintenance mode is not available through MCP.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'SQL query to execute.' },
          project: { type: 'string', description: SQL_PROJECT_DESCRIPTION },
          on_behalf_of_session_id: { type: 'string', description: 'Ignored in read and write modes; maintenance is not available through MCP.' },
          on_behalf_of_actor_type: { type: 'string', description: 'Ignored in read and write modes; maintenance is not available through MCP.' },
          on_behalf_of_actor_id: { type: 'string', description: 'Ignored in read and write modes; maintenance is not available through MCP.' },
          mode: { type: 'string', enum: ['read', 'write'], default: 'read', description: "Query mode: 'read' uses read-only connection, 'write' uses primary with table allowlist." },
          target: { type: 'string', enum: ['project', 'federation'], default: 'project', description: "Query target: 'project' for local DB, 'federation' for cross-project." },
          write_tables: { type: 'array', items: { type: 'string' }, description: 'Tables to allow writes to (write mode only). Must be in the governed allowlist.' },
          params: { type: 'array', description: 'Positional bind parameters. JSON tool calls accept string, finite number, boolean, or null; objects, arrays, and binary values are rejected by the shared core. Signed 64-bit bigint is additionally supported by in-process callers.' },
          reason: { type: 'string', description: 'Audit reason for the query (recommended for write mode).' },
        },
        required: ['query'],
      },
      handler: async (params) => {
        const input = params as unknown as SqlInput;
        return executeSamsSQL(db, readDb, input, sessionContext, federationDb, deps.federationReadDb);
      },
    },
    {
      name: 'sams_rate_retrieval',
      description: RATE_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          entry_id: { type: 'string', description: 'Entry ID to rate.' },
          useful_score: { type: 'number', description: 'Usefulness score (0.0-1.0).' },
          retrieval_mode: { type: 'string', enum: ['context', 'activation', 'search', 'direct_get'], description: 'How the entry was retrieved.' },
          reason: { type: 'string', description: 'Rating reason.' },
          on_behalf_of_session_id: { type: 'string', description: 'Delegation: original session ID.' },
          on_behalf_of_actor_type: { type: 'string', description: 'Optional. Framework role of the directing actor, e.g. principal, partner, associate, assistant, build, plan.' },
          on_behalf_of_actor_id: { type: 'string', description: 'Delegation: original actor ID.' },
        },
        required: ['entry_id', 'useful_score', 'retrieval_mode'],
      },
      handler: async (params) => {
        return rateRetrieval(db, params as unknown as RateRetrievalInput, sessionContext, federationDb, resolvedConfig);  // CP-029.06
      },
    },
    {
      name: 'file_search',
      description: FILE_SEARCH_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query (natural language or keywords).' },
          file_category: { type: 'string', enum: [...FILE_CATEGORIES], description: 'Filter by file category.' },
          file_path_pattern: { type: 'string', description: FILE_SEARCH_PATH_PATTERN_DESCRIPTION },
          section_heading: { type: 'string', description: FILE_SEARCH_SECTION_HEADING_DESCRIPTION },
          cross_project: { type: 'boolean', description: 'Search every active federated project, this one included, unless project_ids or project_group selects projects.' },
          project_ids: { type: 'array', items: { type: 'string' }, description: 'Search exactly these projects (names or UUIDs); this project only if named. An empty list searches this project only; ignored when cross_project is false.' },
          project_group: { type: 'string', description: 'Search this group\'s member projects; this project only if a member. Used only when project_ids is not given.' },
          max_results: { type: 'integer', default: 8, description: 'Maximum results (default from sams.json file_search_max_results; 8 if unset).' },
        },
        required: ['query'],
      },
      handler: async (params) => {
        const startedAtMs = Date.now();
        let observed: FileSearchOutput | null = null;
        let requestSpace: FileRequestSpace | undefined; // CP-stm-108: the call's query space, for the regime
        let presentation: Parameters<typeof recordFileSearchObservation>[1]['presentation'] = null;
        const record = (text: string | (() => string), errorCode: string | null) => observeNonfatally(() => {
          const site = bridgeObservationSite();
          return recordFileSearchObservation(site, { args: params,
            effectiveMaxResults: (params as unknown as FileSearchParams).max_results ?? resolvedConfig?.file_search_max_results ?? FILE_SEARCH_MAX_RESULTS,
            result: observed, presentation, text, errorCode, startedAtMs,
            regime: fileSearchRegime(db, federationDb, site.ownerProjectUuid, observed, requestSpace) });
        }, fileSearchObservationProcessCounters);
        try {
        const projectRow = db.query<{ value: string }, [string]>(
          'SELECT value FROM project_meta WHERE key = ?'
        ).get('project_id');
        const pid = projectRow?.value ?? projectId ?? 'local';
        const uuidRow = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get('project_uuid');
        const result = await executeFileSearchAsync(db, params as any, embeddingProvider,
          { project_id: pid, project_uuid: uuidRow?.value, ...(projectPath === undefined ? {} : { root: projectPath }) }, federationDb, resolvedConfig,
          undefined, request => { requestSpace = request; });
        // CP-stm-099 Part E (§8): the same row forms as the native tool.
        const annotated = withSemanticUnavailable(result, embeddingProvider) as typeof result & Record<string, unknown>;
        observed = annotated;
        const budget = readOutputBudget(resolvedConfig);
        const page = presentFileSearchPage(annotated, { budget });
        presentation = { locations: page.locations, residual: page.residual, budget };
        record(() => JSON.stringify(page.value), null);
        return page.value;
        } catch (error) {
          record('', observationErrorCode(error));
          throw error;
        }
      },
    },

    // ─── Session Tools (CP-037 C-11) ────────────────────────────

    {
      name: 'session_list',
      description: 'List OpenCode sessions with metadata (message count, date range, agents used). Times are UTC.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Maximum sessions to return.' },
          from_date: { type: 'string', description: 'Filter sessions from this date (ISO 8601; no offset means UTC).' },
          to_date: { type: 'string', description: 'Filter sessions until this date (ISO 8601; no offset means UTC).' },
          project: { type: 'string', description: "Project filter: name, path, UUID, or 'all'. Defaults to current project." },
          origin: { type: 'string', enum: ['all', 'direct', 'delegated'], description: "Filter by session origin: 'direct', 'delegated', or 'all' (default)." },
        },
        required: [],
      },
      handler: async (params) => {
        const sessionDb = deps.sessionDb;
        const projectPathVal = deps.projectPath;
        if (!sessionDb || !projectPathVal) {
          return { error: 'Session database not available via MCP bridge' };
        }
        const listParams = params as unknown as SessionListParams;
        const nameRow = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get('project_name');
        const uuidRow = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get('project_uuid');
        const projectName = nameRow?.value ?? projectId ?? 'local';
        const projectUuid = uuidRow?.value ?? projectId ?? 'local';

        const resolved = resolveProjectFilter(
          listParams.project,
          { projectPath: projectPathVal, projectName, samsProjectUuid: projectUuid },
          federationDb ?? null,
          sessionDb,
        );

        if ('error' in resolved) {
          return { error: resolved.error };
        }

        if (resolved.scope === 'all') {
          // CP-stm-094 E4: labels from each session's own directory and recorded tenure.
          const labeler = federationDb ? new ProjectLabeler(federationDb) : null;
          return annotateStale(deps.sessionPipeline, sessionList(sessionDb, listParams, null, { labeler }));
        }

        // CP-stm-094 E4: directory (tenure-checked) union own-certified ids; never unscoped.
        const scope = buildSessionListScope(resolved, sessionDb, db, federationDb ?? null, listOwnershipSource(deps));
        if ('error' in scope) return { error: scope.error };

        return annotateStale(deps.sessionPipeline, sessionList(sessionDb, listParams, scope, { projectName: resolved.projectName }));
      },
    },
    {
      name: 'session_read',
      description: 'Read messages and history from an OpenCode session. Times are UTC.',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'Session ID to read.' },
          limit: { type: 'number', description: 'Maximum messages to return.' },
          offset: { type: 'number', description: 'Message offset (0-based).' },
          exclude_textless_messages: { type: 'boolean', description: 'When true, omit messages whose returned content has no text after applicable filtering. session_read returns text only — tool payloads are never included.' },
          role: { type: 'string', enum: ['user', 'assistant'], description: 'Restrict the source-message window to one stored role. Offset counts role-matched source rows before part filtering; filtered result positions are not session_search message_index.' },
          exclude_synthetic: { type: 'boolean', description: "When true, omit non-empty text parts whose stored `synthetic` value is exactly true. Current non-exhaustive examples include file/@ expansions, reminders, compaction and branch-closure notices, shell notices, and task-return envelopes; the flag, not the examples, controls. Combine with role:'user' and exclude_textless_messages for non-synthetic user-role text." },
        },
        required: ['session_id'],
      },
      handler: async (params) => {
        const sessionDb = deps.sessionDb;
        if (!sessionDb) {
          return { error: 'Session database not available via MCP bridge' };
        }
        return annotateStale(deps.sessionPipeline, sessionRead(sessionDb, params as unknown as SessionReadParams));
      },
    },
    {
      name: 'session_search',
      description: "Search for content within OpenCode session messages: by words and, when available, meaning in this project's sessions; by words only in other projects' sessions. Times are UTC.",
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query string.' },
          session_id: { type: 'string', description: 'Search within specific session only.' },
          limit: { type: 'number', description: 'Maximum results (default from sams.json session_search_max_results; 20 if unset).' },
          project: { type: 'string', description: "Project filter: name, path, UUID, or 'all'. Routes to that project's session indexes." },
          offset: { type: 'integer', default: 0 },
        },
        required: ['query'],
      },
      handler: async (params) => {
        const sessionDb = deps.sessionDb;
        const projectPathVal = deps.projectPath;
        if (!sessionDb || !projectPathVal) {
          return { error: 'Session database not available via MCP bridge' };
        }
        const searchParams = params as unknown as SessionSearchParams;
        const nameRow = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get('project_name');
        const uuidRow = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get('project_uuid');
        const projectName = nameRow?.value ?? projectId ?? 'local';
        const projectUuid = uuidRow?.value ?? projectId ?? 'local';

        const resolved = resolveProjectFilter(
          searchParams.project,
          { projectPath: projectPathVal, projectName, samsProjectUuid: projectUuid },
          federationDb ?? null,
          sessionDb,
        );

        if ('error' in resolved) {
          return { error: resolved.error };
        }

        const found = await sessionSearchWithProject(sessionDb, db, embeddingProvider, searchParams, resolved, federationDb ?? null, resolvedConfig);
        // CP-stm-099 Part D: the same object as the native tool (page members, excerpt note), returned as an object.
        const page = presentSessionSearch(found, {}, {
          offset: sessionSearchOffset(searchParams),
          limit: searchParams.limit ?? resolvedConfig?.session_search_max_results ?? SESSION_SEARCH_MAX_RESULTS,
          budget: readOutputBudget(resolvedConfig),
          finish: (value) => JSON.stringify(annotateStale(deps.sessionPipeline, withSemanticUnavailable(value, embeddingProvider))),
        });
        // Return exactly the annotated object whose bytes were fitted, not the unannotated
        // intermediate value (which would omit this call's meaning note/GPU condition).
        return JSON.parse(page.text);
      },
    },
    {
      name: 'session_info',
      description: 'Get metadata and statistics about an OpenCode session. Times are UTC.',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'Session ID to inspect.' },
        },
        required: ['session_id'],
      },
      handler: async (params) => {
        const sessionDb = deps.sessionDb;
        if (!sessionDb) {
          return { error: 'Session database not available via MCP bridge' };
        }
        return annotateStale(deps.sessionPipeline, sessionInfo(sessionDb, params as unknown as SessionInfoParams, federationDb));
      },
    },
  ];
}

/**
 * @deprecated Compatibility alias for the MCP definition scaffold.
 * Returns tool definitions only; it does not start a server or create a transport.
 * Models the complete definition set, including sams_get_context, for future transport work.
 */
export function startMCPBridge(deps: MCPBridgeDeps): MCPToolDefinition[] {
  return createMCPTools(deps);
}
