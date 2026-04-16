/**
 * Module 8 — MCP Bridge (§2.1, §2.7)
 * Optional MCP server exposing SAMS Core tools for cross-harness compatibility.
 *
 * Transport: stdio (standard I/O pipes). HTTP transport is Phase 2.
 * Capabilities: All SAMS Core tools. NO Mode 1/2, NO direct ICM coordination.
 *
 * This is a secondary interface — plugin hooks are primary.
 * The bridge wraps SAMS Core functions as MCP tool definitions.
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
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../write/tools.js';
import { hybridSearch } from '../read/search.js';
import { getState, executeSamsSQL } from '../read/tools.js';
import { rateRetrieval } from '../read/feedback.js';
import { getContext } from '../injection/pipeline.js';
import { executeFileSearchAsync } from '../files/search.js';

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
  projectId?: string;
  /** Whether sqlite-vec extension is available (gates vec0 search) */
  vecAvailable?: boolean;
}

// ─── Tool Registration ──────────────────────────────────────

/**
 * Create all 9 SAMS tool definitions for MCP registration (CP-012: sams_query and sams_delta removed).
 * Each tool validates input, calls the underlying module function, and formats output.
 */
export function createMCPTools(deps: MCPBridgeDeps): MCPToolDefinition[] {
  const { db, readDb, embeddingProvider, sessionContext, federationDb, projectId, vecAvailable } = deps;

  return [
    {
      name: 'sams_write',
      description: 'Write a new state entry to SAMS storage',
      inputSchema: { type: 'object', properties: { type: { type: 'string' }, content: { type: 'string' } }, required: ['type', 'content'] },
      handler: async (params) => {
        return await writeEntry(db, params as unknown as WriteInput, embeddingProvider, sessionContext, federationDb, projectId);
      },
    },
    {
      name: 'sams_update',
      description: 'Update an existing state entry (optimistic locking via version)',
      inputSchema: { type: 'object', properties: { entry_id: { type: 'string' }, version: { type: 'number' }, compact_summary: { type: 'string' } }, required: ['entry_id', 'version'] },
      handler: async (params) => {
        return await updateEntry(db, params as unknown as UpdateInput, embeddingProvider, sessionContext, federationDb);
      },
    },
    {
      name: 'sams_supersede',
      description: 'Supersede an existing entry with new content',
      inputSchema: { type: 'object', properties: { entry_id: { type: 'string' }, new_content: { type: 'string' }, reason: { type: 'string' } }, required: ['entry_id', 'new_content', 'reason'] },
      handler: async (params) => {
        return await supersedeEntry(db, params as unknown as SupersedeInput, embeddingProvider, sessionContext, federationDb, projectId);
      },
    },
    {
      name: 'sams_merge',
      description: 'Merge multiple entries into a single synthesized entry',
      inputSchema: { type: 'object', properties: { content: { type: 'string' }, source_entry_ids: { type: 'array' } }, required: ['content', 'source_entry_ids'] },
      handler: async (params) => {
        return await mergeEntries(db, params as unknown as MergeInput, embeddingProvider, sessionContext);
      },
    },
    {
      name: 'sams_search',
      description: 'Search and filter state entries. When query is provided: hybrid FTS5+vector search with RRF fusion ranking. When query is omitted: structured metadata filter returning entries by modified_at DESC. Supports all metadata filters in both modes.',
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
          since: { type: 'string', description: 'ISO 8601 — only entries modified after this time.' },
          max_results: { type: 'integer', default: 10 },
          cross_project: { type: 'boolean', default: false, description: 'Search across all federated projects.' },
          project_group: { type: 'string', description: 'Search within a specific project group.' },
          include_scoring: { type: 'boolean', default: false, description: 'Include per-component scoring breakdown in results.' },
          actor_type: { type: 'string', description: "Filter by author type (e.g., 'agent', 'system', 'user')." },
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
        const searchContext = {
          session_index: sessionContext?.session_index ?? 1,
          current_phase: phaseRow?.value ?? null,
          project_id: projectRow?.value ?? sessionContext?.project_path ?? 'local',
        };
        return await hybridSearch(db, params as unknown as SearchInput, embeddingProvider, searchContext, vecAvailable);
      },
    },
    {
      name: 'sams_get_state',
      description: 'Get full details for specific state entries by ID',
      inputSchema: { type: 'object', properties: { entry_ids: { type: 'array' } }, required: ['entry_ids'] },
      handler: async (params) => {
        return getState(db, params as unknown as GetStateInput);
      },
    },
    {
      name: 'sams_get_context',
      description: 'Get injection context (Tier 1 + Tier 2 state for session)',
      inputSchema: { type: 'object', properties: {} },
      handler: async (params) => {
        return await getContext(db, params as unknown as GetContextInput, embeddingProvider ?? undefined, sessionContext);
      },
    },
    {
      name: 'sams_sql',
      description: 'Execute governed SQL queries against SAMS database. Read mode uses a read-only connection; write mode uses the primary connection with table allowlist. Supports federation target for cross-project queries.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'SQL query to execute.' },
          mode: { type: 'string', enum: ['read', 'write'], default: 'read', description: "Query mode: 'read' uses read-only connection, 'write' uses primary with table allowlist." },
          target: { type: 'string', enum: ['project', 'federation'], default: 'project', description: "Query target: 'project' for local DB, 'federation' for cross-project." },
          write_tables: { type: 'array', items: { type: 'string' }, description: 'Tables to allow writes to (write mode only). Must be in the governed allowlist.' },
          params: { type: 'array', description: 'Positional bind parameters for the SQL query.' },
          reason: { type: 'string', description: 'Audit reason for the query (recommended for write mode).' },
        },
        required: ['query'],
      },
      handler: async (params) => {
        const input = params as unknown as SqlInput;
        return executeSamsSQL(db, readDb, input, sessionContext, federationDb);
      },
    },
    {
      name: 'sams_rate_retrieval',
      description: 'Rate the usefulness of a retrieved state entry (state-manager only)',
      inputSchema: { type: 'object', properties: { entry_id: { type: 'string' }, useful_score: { type: 'number' }, retrieval_mode: { type: 'string' } }, required: ['entry_id', 'useful_score', 'retrieval_mode'] },
      handler: async (params) => {
        return rateRetrieval(db, params as unknown as RateRetrievalInput, sessionContext);
      },
    },
    {
      name: 'file_search',
      description: 'Search project file contents (FTS5 keyword + optional vec0 semantic). Returns matching file chunks with file path, section heading, line range, and write authority.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query (natural language or keywords).' },
          file_category: { type: 'string', enum: ['project_file', 'config', 'todo_registry', 'roadmap', 'sams_export'], description: 'Filter by file category.' },
          file_path_pattern: { type: 'string', description: 'Glob pattern to filter by file path.' },
          max_results: { type: 'integer', default: 8, description: 'Maximum results to return.' },
        },
        required: ['query'],
      },
      handler: async (params) => {
        const projectRow = db.query<{ value: string }, [string]>(
          'SELECT value FROM project_meta WHERE key = ?'
        ).get('project_id');
        const pid = projectRow?.value ?? projectId ?? 'local';
        return await executeFileSearchAsync(db, params as any, embeddingProvider, pid, federationDb);
      },
    },
  ];
}

/**
 * Start the MCP Bridge server (optional, secondary interface).
 * Phase 1: Creates tool definitions; actual MCP server transport deferred.
 * CP-012: MCP Bridge agents get all tools including sams_get_context.
 */
export function startMCPBridge(deps: MCPBridgeDeps): MCPToolDefinition[] {
  const tools = createMCPTools(deps);
  // Phase 1: Return tool definitions. Actual stdio MCP server implementation deferred.
  // MCP Bridge mode: all tools available (hooks unavailable, agents need manual access)
  return tools;
}
