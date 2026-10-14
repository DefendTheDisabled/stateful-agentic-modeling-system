/**
 * Module 5 — Injection Pipeline (§6.5)
 * 14-step session-start pipeline: session boundary → Tier 1 → scoring → budget fill → formatting
 *
 * ⚠ Injection path uses base_score, NOT RRF (HM-03-001)
 * ⚠ Content gate applied in application code, not SQL (HM-03-003)
 * ⚠ Partitioned budget: 40% reserved for current_phase (HM-05-001)
 * ⚠ MMR runs per-partition NOT globally (HM-05-002)
 * ⚠ Deterministic tie-breaking on ALL surfaces (HM-03-012)
 * ⚠ Cold start returns JSON with metadata.cold_start = true (HM-09-001)
 * ⚠ Three-contract separation: tool returns JSON, no XML wrapping (HM-04-001)
 */

import type { Database } from 'bun:sqlite';
import type {
  GetContextInput,
  GetContextOutput,
  InjectionEntry,
  InjectionState,
  InjectionMetadata,
  ListedInjectionEntry,
  EpistemicStatus,
  DeltaSummary,
  DeltaDetail,
  CrossProjectNotification,
  AvailableStateEntry,
  EmbeddingProvider,
  SessionContext,
  EntryType,
} from '../types.js';
import { ENTRY_TYPES, assertActiveEntryType, isActiveEntryType } from '../types.js';
import {
  DEFAULT_MAX_INJECTION_TOKENS,
  TIER_1_BUDGET_RATIO,
  TIER_1_BUDGET_CAP,
  INDEX_TOKEN_BUDGET,
  INACTIVITY_RESUME_THRESHOLD_DAYS,
  INACTIVITY_WEIGHTS,
} from '../constants.js';
import { getDecayConfig } from '../plugin/config.js';
import type { SamsConfig } from '../plugin/config.js';
import { buildInjectionCTE } from '../scoring/cte.js';
import { computeContentGate } from '../scoring/relevance.js';
import { cosineSimilarity } from '../utils/math.js';
import { fillTier2Budget, type BudgetCandidate } from './budget.js';
import { checkReintroduction } from './reintroduction.js';
import { computeContentHash } from './anti-feedback.js';
import { computeObservedRevision } from './revision.js';
import { displayEntryId, formatListedPins, formatStateBlock } from './formatting.js';
import { projectEntryEventDates, eventAgeDays, eventTimeMs } from '../core/entry-events.js';
import { findReplacement } from '../core/replacement.js';
import { samsDebug } from '../core/debug.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

// ─── Row Types from SQL Queries ────────────────────────────────

interface ScoredRow {
  entry_id: string;
  type: string;
  section: string | null;
  title: string | null;
  estimated_tokens: number | null;
  confidence: number;
  epistemic_status: string;
  foundational: number;
  tags: string | null;
  modified_at: string;
  subject_type: string | null;
  subject_id: string | null;
  current_retrieval_strength: number;
  storage_strength: number;
  access_utility_sum: number;
  times_derived: number;
  stability: number;
  raw_base_score: number;
  base_score: number;
  // Added by wrapper query:
  content: string;
  compact_summary: string | null;
  metadata: string | null;
  effective_tokens: number;
  id: number; // rowid from state_entries
}

interface Tier1Row {
  id: number;
  entry_id: string;
  type: string;
  section: string | null;
  title: string | null;
  content: string;
  compact_summary: string | null;
  metadata: string | null;
  confidence: number;
  estimated_tokens: number | null;
  foundational: number;
  epistemic_status: string;
  modified_at: string;
  tags: string | null;
  subject_type: string | null;
  subject_id: string | null;
}

interface ProjectMetaRow {
  key: string;
  value: string;
}

interface SessionRow {
  ended_at: string | null;
  last_activity_at: string | null;
}

interface NotificationRow {
  from_project_id: string;
  notification_type: string;
  content: string;
  created_at: string;
}

// ─── Main Pipeline ─────────────────────────────────────────────

/**
 * CP-stm-078 §4.2: a start block selected for storage in OpenCode history. Every chosen entry
 * is rendered in full (never a reference or a skip); delivery categories remain, but CP-stm-085
 * removes their reinforcement effects; each logged row carries the start's notice key and
 * the entry's revision, and is not held until the stored notice is confirmed.
 */
export interface StartSelection {
  noticeKey: string;
}

/**
 * Execute the 14-step session-start injection pipeline (§6.5).
 *
 * This is Contract A (public tool) — returns structured JSON.
 * No markdown wrapping, no <sams:state> markers.
 *
 * @param db Database connection (governed write or read)
 * @param params Internal Mode-1 context-assembly input parameters
 * @param embeddingProvider Optional embedding provider for content_gate and MMR
 * @param sessionContext Optional in-memory session context
 * @param start CP-stm-078: present when the selection is a stored start block
 */
export async function getContext(
  db: Database,
  params: GetContextInput,
  embeddingProvider?: EmbeddingProvider,
  sessionContext?: SessionContext,
  federationDb?: Database | null,
  config?: SamsConfig, // CP-050: trailing optional config authority (Class C wiring + decay)
  start?: StartSelection,
): Promise<GetContextOutput> {
  // CP-050: per-call params.max_tokens overrides; otherwise config; otherwise constant.
  const maxTokens = params.max_tokens ?? config?.injection_max_tokens ?? DEFAULT_MAX_INJECTION_TOKENS;
  const injectionStartMs = Date.now();
  const selectedAt = new Date(injectionStartMs).toISOString();
  const eventDates = new Map<string, string | null>();

  samsDebug.info('injection', 'Injection pipeline started', { sessionId: params.session_id, maxTokens });

  // ─── Step 1: IDENTIFY PROJECT ─────────────────────────────
  const projectId = params.project_id ??
    sessionContext?.project_path ??
    resolveProjectId(db);
  const projectName = getProjectMeta(db, 'project_name') ?? projectId;
  const projectUuid = getProjectMeta(db, 'project_uuid') ?? projectId;

  // ─── Step 2: DETERMINE SESSION BOUNDARY ───────────────────
  const sessionBoundary = params.session_id
    ? resolveSessionBoundary(db, params.session_id)
    : null;

  // ─── Step 3: CHECK NOTIFICATIONS ──────────────────────────
  // Query unread cross-project notifications from federation.db (§6.5 Step 3).
  // If federation.db is unavailable: skip notifications silently.
  const notifications: CrossProjectNotification[] = [];
  if (federationDb) {
    try {
      const rows = federationDb.query<NotificationRow, [string]>(
        `SELECT from_project_id, notification_type, content, created_at
         FROM cross_project_notifications
         WHERE to_project_id = ? AND read = 0
         ORDER BY created_at ASC`,
      ).all(projectUuid);

      for (const row of rows) {
        // Resolve from_project_id UUID to human-readable name
        let fromProjectName = row.from_project_id;
        try {
          const nameRow = federationDb.query<{ name: string }, [string]>(
            'SELECT name FROM projects WHERE id = ?'
          ).get(row.from_project_id);
          if (nameRow) fromProjectName = nameRow.name;
        } catch {
          // Non-fatal — use raw ID as fallback
        }

        notifications.push({
          from_project: fromProjectName,
          type: row.notification_type as 'info' | 'action_required' | 'fyi',
          content: row.content,
          created_at: row.created_at,
        });
      }

      // Mark notifications as read
      if (rows.length > 0) {
        federationDb.query(
          `UPDATE cross_project_notifications
           SET read = 1, read_at = datetime('now')
           WHERE to_project_id = ? AND read = 0`,
        ).run(projectUuid);
      }
    } catch (err) {
      samsDebug.warn('injection', 'Federation notification check failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ─── Step 4: LOAD TIER 1 ─────────────────────────────────
  const statusRow = loadStatus(db);
  const tier1Rows = loadTier1(db).filter(row => row.entry_id !== statusRow?.entry_id);

  // ─── Step 5: APPLY TIER 1 BUDGET ──────────────────────────
  // CP-050 (1e): tier1_budget_ratio / tier1_budget_cap wired to config (constant fallback).
  const tier1Budget = Math.min(
    maxTokens * (config?.tier1_budget_ratio ?? TIER_1_BUDGET_RATIO),
    config?.tier1_budget_cap ?? TIER_1_BUDGET_CAP,
  );
  const statusTokens = statusRow ? statusRow.estimated_tokens ?? Math.ceil(statusRow.content.length / 4) : 0;
  const pins = applyTier1Budget(tier1Rows, Math.max(0, tier1Budget - statusTokens));
  const tier1Entries = statusRow
    ? [rowToInjectionEntry(statusRow, statusRow.content, statusTokens), ...pins.entries] : pins.entries;
  const listedPins = pins.listed;
  const tier1Tokens = statusTokens + pins.tokensUsed;
  projectEntryEventDates(db, [...tier1Entries, ...listedPins].map(e => e.entry_id), selectedAt, eventDates);
  for (const entry of [...tier1Entries, ...listedPins]) {
    entry.staleness_days = eventAgeDays(eventDates.get(entry.entry_id) ?? null, selectedAt);
  }
  const listedSectionTokens = formatListedPins(listedPins, projectName).length / 4;

  // ─── Step 6: COMPUTE TIER 2 BUDGET ────────────────────────
  const remainingTokens = Math.max(0, maxTokens - tier1Tokens - listedSectionTokens);

  // Get current session index and phase for scoring
  const currentSessionIndex = sessionContext?.session_index ??
    parseInt(getProjectMeta(db, 'session_counter') ?? '1', 10);
  const currentPhase = getProjectMeta(db, 'current_phase') ?? null;

  // ─── CP-031.01: DETECT INACTIVITY (§6.6 Scenario C) ──────
  let coldStartScenario: 'C' | null = null;
  let weightOverrides: { retrieval_strength: number; storage_strength: number; access_frequency: number; times_derived: number } | undefined;

  const lastSessionStart = getProjectMeta(db, 'last_session_start');
  let daysSinceLastActive: number | null = null;

  if (lastSessionStart) {
    daysSinceLastActive = (Date.now() - new Date(lastSessionStart).getTime()) / (1000 * 60 * 60 * 24);
  } else {
    // Derive from injection_log max timestamp
    const maxInjection = db.query<{ max_at: string | null }, []>(
      `SELECT MAX(injected_at) AS max_at FROM injection_log`
    ).get();
    if (maxInjection?.max_at) {
      daysSinceLastActive = (Date.now() - new Date(maxInjection.max_at).getTime()) / (1000 * 60 * 60 * 24);
    }
  }

  if (daysSinceLastActive !== null && daysSinceLastActive > INACTIVITY_RESUME_THRESHOLD_DAYS) {
    coldStartScenario = 'C';
    weightOverrides = { ...INACTIVITY_WEIGHTS };
    samsDebug.info('injection', 'Cold Start Scenario C detected', {
      daysSinceLastActive: Math.round(daysSinceLastActive),
      threshold: INACTIVITY_RESUME_THRESHOLD_DAYS,
      adjustedWeights: weightOverrides,
    });
  }

  // ─── Step 7: SCORE TIER 2 ────────────────────────────────
  const scoredCandidates = await scoreTier2(
    db, currentSessionIndex, currentPhase,
    params.user_prompt ?? null, embeddingProvider,
    weightOverrides, coldStartScenario, config, statusRow?.entry_id ?? null,
  );

  samsDebug.debug('injection', 'Scoring complete', { candidateCount: scoredCandidates.length, contentGateRange: scoredCandidates.length > 0 ? [Math.min(...scoredCandidates.map(c => c.relevance_score)).toFixed(3), Math.max(...scoredCandidates.map(c => c.relevance_score)).toFixed(3)] : [0, 0] });

  // ─── Steps 8-9: FILL TIER 2 TO BUDGET ────────────────────
  const budgetResult = fillTier2Budget(
    scoredCandidates,
    remainingTokens,
    currentPhase,
  );

  // Apply reintroduction checks to selected entries
  const tier2Entries = applyReintroduction(
    db, budgetResult.selected, params.session_id ?? null, projectName, start !== undefined,
  );

  const tier2Tokens = budgetResult.tokens_used;

  samsDebug.info('injection', 'Budget fill complete', { phaseEntries: budgetResult.phase_selected.length, phaseTokens: budgetResult.phase_tokens, generalEntries: budgetResult.general_selected.length, generalTokens: budgetResult.general_tokens, totalSelected: tier2Entries.length, tokensUsed: tier2Tokens });
  samsDebug.debug('injection', 'Reintroduction applied', { checked: budgetResult.selected.length, skipped: budgetResult.selected.length - tier2Entries.length, full: tier2Entries.filter(e => e.injection_type === 'initial').length, reference: tier2Entries.filter(e => e.injection_reason === 'reintroduction_reference').length, delta: tier2Entries.filter(e => e.injection_reason === 'reintroduction_delta').length });

  // ─── Step 10: COMPUTE DELTA ───────────────────────────────
  const deltaSummary = sessionBoundary
    ? computeDelta(db, sessionBoundary)
    : null;

  // ─── Step 11: BUILD AVAILABLE-STATE INDEX ─────────────────
  const selectedIds = new Set([
    ...tier1Entries.map(e => e.entry_id),
    ...tier2Entries.map(e => e.entry_id),
  ]);
  const availableIndex = buildAvailableStateIndex(
    scoredCandidates, selectedIds, config?.index_token_budget ?? INDEX_TOKEN_BUDGET,
  );
  projectEntryEventDates(db, [...tier2Entries, ...availableIndex].map(e => e.entry_id), selectedAt, eventDates);
  for (const entry of tier2Entries) {
    entry.staleness_days = eventAgeDays(eventDates.get(entry.entry_id) ?? null, selectedAt);
  }
  for (const entry of availableIndex) {
    entry.staleness_days = eventAgeDays(eventDates.get(entry.entry_id) ?? null, selectedAt) ?? null;
  }

  // ─── Step 12: LOG INJECTION ───────────────────────────────
  if (params.session_id) {
    logInjections(db, tier1Entries, tier2Entries, params.session_id, start);
  }

  // ─── Steps 13-14: BUILD AND RETURN ────────────────────────
  // Top tags computation
  const topTags = computeTopTags(scoredCandidates);

  const metadata: InjectionMetadata = {
    project_id: projectId,
    project_name: projectName,
    selected_at: selectedAt,
    status_entry_id: statusRow?.entry_id ?? null,
    selection_max_tokens: maxTokens,
    full_pin_estimated_tokens: tier1Tokens,
    listed_pins_tokens: listedSectionTokens,
    scored_allowance: remainingTokens,
    allocation_overage: Math.max(0, tier1Tokens + listedSectionTokens - maxTokens),
    tokens_used: 0,
    tokens_remaining: maxTokens,
    tier_1_entries: tier1Entries.length,
    tier_2_entries: tier2Entries.length,
    entries_available: scoredCandidates.length - budgetResult.selected.length,
    session_boundary: sessionBoundary,
    cold_start: tier1Entries.length === 0 && scoredCandidates.length === 0,
    scoring_mode: params.user_prompt ? 'query_aware' : 'base',
    cold_start_scenario: coldStartScenario,
  };

  const result: InjectionState = {
    tier_1_content: tier1Entries,
    tier_2_content: tier2Entries,
    listed_pins: listedPins,
    delta_summary: deltaSummary,
    notifications,
    available_state_index: availableIndex,
    top_tags: topTags,
    metadata,
  };

  // A6 measures the exact shipping wrapper, not allocation estimates or a body-only view.
  metadata.tokens_used = formatStateBlock(result).length / 4;
  metadata.tokens_remaining = maxTokens - metadata.tokens_used;
  samsDebug.info('injection', 'Injection pipeline complete', { tier1: tier1Entries.length, tier2: tier2Entries.length, tokensUsed: metadata.tokens_used, entriesSelected: tier1Entries.length + tier2Entries.length, durationMs: Date.now() - injectionStartMs });

  return result;
}

// ─── Step Implementations ──────────────────────────────────────

/** Resolve project ID from project_meta (Step 1) */
function resolveProjectId(db: Database): string {
  return getProjectMeta(db, 'project_id') ?? 'unknown';
}

/** Get a project_meta value */
function getProjectMeta(db: Database, key: string): string | null {
  const row = db.query<ProjectMetaRow, [string]>(
    'SELECT value FROM project_meta WHERE key = ?'
  ).get(key);
  return row?.value ?? null;
}

/**
 * Resolve session boundary for delta computation (Step 2, §6.5).
 *
 * Canonical resolve_session_boundary(current_session_id) per §6.5:
 * 1. Find most recent CLOSED previous session (ended_at IS NOT NULL, id != current)
 * 2. If found: return its ended_at
 * 3. Find MAX(last_activity_at) from previous sessions (id != current)
 * 4. If found: return it
 * 5. First-ever session / no previous sessions: return NULL
 *
 * CRITICAL: Excludes the current session at every step. Using the current session's
 * timestamps would set the boundary to "now", making delta summaries always empty.
 */
export function resolveSessionBoundary(db: Database, sessionId: string): string | null {
  // Step 1: Most recent closed previous session
  const prevClosed = db.query<{ ended_at: string }, [string]>(`
    SELECT ended_at FROM sessions
    WHERE id != ? AND ended_at IS NOT NULL
    ORDER BY ended_at DESC LIMIT 1
  `).get(sessionId);

  if (prevClosed?.ended_at) return prevClosed.ended_at;

  // Step 2: Most recent activity from any previous session
  const prevActivity = db.query<{ max_activity: string | null }, [string]>(`
    SELECT MAX(last_activity_at) as max_activity FROM sessions
    WHERE id != ?
  `).get(sessionId);

  if (prevActivity?.max_activity) return prevActivity.max_activity;

  // Step 3: First-ever session — no previous session exists
  return null;
}

/** Load all Tier 1 (ALWAYS_LOADED) entries (Step 4) */
function loadTier1(db: Database): Tier1Row[] {
  return db.query<Tier1Row, []>(`
    SELECT id, entry_id, type, section, title, content, compact_summary,
           confidence, estimated_tokens, foundational, epistemic_status,
           modified_at, tags, subject_type, subject_id, metadata
    FROM state_entries
    WHERE injection_priority = 'ALWAYS_LOADED'
      AND invalid_at IS NULL
      AND epistemic_status NOT IN ('eliminated', 'superseded')
      AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
    ORDER BY
      CASE type
        WHEN 'project_state' THEN 1
        WHEN 'constraint' THEN 2
        WHEN 'working_model' THEN 3
        ELSE 4
      END,
      modified_at DESC, entry_id ASC
  `).all().filter(row => isActiveEntryType(row.type));
}

/** A5: creation/numeric-row order, no pin requirement and no automatic legacy repair. */
function loadStatus(db: Database): Tier1Row | null {
  return db.query<Tier1Row, []>(`
    SELECT id, entry_id, type, section, title, content, compact_summary,
           confidence, estimated_tokens, foundational, epistemic_status,
           modified_at, tags, subject_type, subject_id, metadata
    FROM state_entries
    WHERE type = 'project_state' AND section = 'project-status'
      AND invalid_at IS NULL AND injection_priority != 'ARCHIVE'
      AND epistemic_status NOT IN ('eliminated', 'superseded')
    ORDER BY created_at DESC, id DESC LIMIT 1
  `).get() ?? null;
}

/**
 * Apply Tier 1 budget cap (Step 5, §6.4).
 * CP-stm-085 A3: whole bodies fit; every overflow pin is separate navigation.
 */
function applyTier1Budget(
  rows: Tier1Row[],
  budget: number,
): { entries: InjectionEntry[]; listed: ListedInjectionEntry[]; tokensUsed: number } {
  const entries: InjectionEntry[] = [];
  const listed: ListedInjectionEntry[] = [];
  let tokensUsed = 0;

  for (const row of rows) {
    const tokens = row.estimated_tokens ?? Math.ceil(row.content.length / 4);

    if (tokensUsed + tokens <= budget) {
      // Fits within budget — use full content
      entries.push(rowToInjectionEntry(row, row.content, tokens));
      tokensUsed += tokens;
    } else {
      assertActiveEntryType(row.type, 'entry_id');
      listed.push({ entry_id: row.entry_id, type: row.type, section: row.section,
        title: row.title, confidence: row.confidence,
        epistemic_status: row.epistemic_status as EpistemicStatus,
        compact_summary: row.compact_summary,
        compact_summary_source: summarySource(row.metadata) });
    }
  }

  return { entries, listed, tokensUsed };
}

function summarySource(metadata: string | null): string | null {
  try { return JSON.parse(metadata ?? '{}').compact_summary_source ?? null; }
  catch { return null; }
}

function rowToInjectionEntry(row: Tier1Row, content: string, tokens: number): InjectionEntry {
  assertActiveEntryType(row.type, 'entry_id');

  return {
    entry_id: row.entry_id,
    type: row.type as EntryType,
    section: row.section,
    title: row.title,
    content,
    confidence: row.confidence,
    epistemic_status: row.epistemic_status as EpistemicStatus,
    compact_summary: row.compact_summary,
    compact_summary_source: summarySource(row.metadata),
    // Hash raw full content; heading shifts and navigation do not change revision evidence.
    canonical_hash: computeContentHash(content),
    // FIX-V3: Tier 1 entries are always initial injections
    injection_type: 'initial' as const,
    // CP-stm-078 §4.3: revision of the stored entry (Tier 1 rows are never invalidated)
    observed_revision: computeObservedRevision(row.content, row.epistemic_status, null),
  };
}

/**
 * Score Tier 2 candidates (Step 7).
 *
 * Runs the injection CTE, applies content_gate in application code,
 * and returns BudgetCandidate objects ready for budget fill.
 */
async function scoreTier2(
  db: Database,
  currentSessionIndex: number,
  currentPhase: string | null,
  userPrompt: string | null,
  embeddingProvider?: EmbeddingProvider,
  weightOverrides?: { retrieval_strength: number; storage_strength: number; access_frequency: number; times_derived: number },
  coldStartScenario?: 'C' | null,
  config?: SamsConfig, // CP-050: in-memory decay authority (local path)
  excludedStatusId: string | null = null,
): Promise<BudgetCandidate[]> {
  // CP-050: local decay authority is the threaded in-memory config (DD-L3). Absent config
  // (legacy/test) falls back to snapshot → legacy project_meta → constants.
  const decayConfig = getDecayConfig(db, config);

  // Build and execute the injection CTE
  const cteParams = {
    current_session_index: currentSessionIndex,
    current_phase: currentPhase,
    w_session: 1.0,
    w_calendar: 0.3,
    stability_base: 8.0,
    stability_min: 3.0,
    stability_max: 100.0,
    spacing_bonus_factor: 0.5,
    spacing_normalization: 3.0,
    spacing_clamp: 10.0,
    rs_floor: 0.05,
    utility_decay_rate: decayConfig.utility_decay_rate,
    stability_decay_rate: decayConfig.stability_decay_rate,
    utility_prior_strength: decayConfig.utility_prior_strength,
    utility_prior_mean: decayConfig.utility_prior_mean,
    weight_overrides: weightOverrides,
  };

  const baseSql = buildInjectionCTE(cteParams);

  // Wrap the CTE in a subquery to add content and compute estimated_tokens
  // CP-031.01: When Scenario C is active, suppress entries with storage_strength < 1.5
  const scenarioCFilter = coldStartScenario === 'C'
    ? 'AND ij.storage_strength >= 1.5'
    : '';

  const injectionSql = `
    SELECT ij.*,
      se.content,
      se.compact_summary,
      se.metadata,
      se.id,
      COALESCE(ij.estimated_tokens,
        CAST(CEIL(CAST(LENGTH(se.content) AS REAL) / 4.0) AS INTEGER)) as effective_tokens
    FROM (${baseSql}) ij
    JOIN state_entries se ON ij.entry_id = se.entry_id
      AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
      AND ($excluded_status_id IS NULL OR se.entry_id != $excluded_status_id)
    ${scenarioCFilter}
    ORDER BY ij.base_score DESC, ij.modified_at DESC, ij.entry_id ASC
  `;

  const rows = db.query<ScoredRow, Record<string, any>>(
    injectionSql
  ).all({
    $current_session_index: currentSessionIndex,
    $current_phase: currentPhase,
    $excluded_status_id: excludedStatusId,
    $utility_decay_rate: decayConfig.utility_decay_rate,
    $stability_decay_rate: decayConfig.stability_decay_rate,
    $utility_prior_strength: decayConfig.utility_prior_strength,
    $utility_prior_mean: decayConfig.utility_prior_mean,
  }).filter(row => isActiveEntryType(row.type));

  // Compute content_gate if user_prompt is provided
  let promptEmbedding: Float32Array | null = null;
  if (userPrompt && embeddingProvider) {
    promptEmbedding = await embeddingProvider.embedQuery(userPrompt);
  }

  // Read stored embeddings from vec_state_entries for content_gate and MMR
  // ⚠ FIX-H2: Read stored embeddings instead of re-embedding every entry (N × 50-2000ms)
  // vec0 virtual tables: use individual rowid lookups (safe pattern from audn.ts/archival.ts)
  const entryEmbeddings = new Map<string, Float32Array>();
  if (rows.length > 0) {
    for (const row of rows) {
      try {
        const embRow = db.query<{ content_embedding: any }, [number]>(
          `SELECT content_embedding FROM vec_state_entries WHERE rowid = ?`
        ).get(row.id);

        if (embRow?.content_embedding) {
          const emb = embRow.content_embedding instanceof Uint8Array
            ? new Float32Array(embRow.content_embedding.buffer)
            : embRow.content_embedding instanceof Float32Array
              ? embRow.content_embedding
              : null;
          if (emb) {
            entryEmbeddings.set(row.entry_id, emb);
          }
        }
      } catch {
        // vec_state_entries may not exist or entry has no embedding — skip
      }
    }
  }

  // Build BudgetCandidate objects with content_gate applied
  const candidates: BudgetCandidate[] = rows.map(row => {
    let contentGate = 1.0; // Default: bypass when no prompt

    if (promptEmbedding) {
      const entryEmb = entryEmbeddings.get(row.entry_id);
      if (entryEmb) {
        const cosSim = cosineSimilarity(entryEmb, promptEmbedding);
        contentGate = computeContentGate(cosSim, row.foundational === 1);
      } else {
        // Entry lacks embedding — use floor value
        contentGate = row.foundational === 1 ? 0.40 : 0.10;
      }
    }

    // relevance_score = base_score × content_gate
    // Note: base_score from CTE already includes eff_conf × status × phase
    // but NOT content_gate (applied here in app code)
    const relevanceScore = row.base_score * contentGate;

    return {
      entry_id: row.entry_id,
      type: row.type,
      section: row.section,
      title: row.title,
      content: row.content,
      compact_summary: row.compact_summary ?? null,
      compact_summary_source: JSON.parse(row.metadata ?? '{}').compact_summary_source ?? null,
      estimated_tokens: row.effective_tokens,
      relevance_score: relevanceScore,
      tags: row.tags,
      subject_type: row.subject_type,
      subject_id: row.subject_id,
      modified_at: row.modified_at,
      foundational: row.foundational,
      confidence: row.confidence,
      epistemic_status: row.epistemic_status,
      embedding: entryEmbeddings.get(row.entry_id) ?? null,
    };
  });

  // Re-sort by relevance_score after content_gate application
  candidates.sort((a, b) => {
    if (a.relevance_score !== b.relevance_score) {
      return b.relevance_score - a.relevance_score;
    }
    if (a.modified_at !== b.modified_at) {
      return a.modified_at < b.modified_at ? 1 : -1;
    }
    return a.entry_id < b.entry_id ? -1 : 1;
  });

  return candidates;
}

/**
 * Apply reintroduction checks to selected Tier 2 entries (Step 10, §6.7).
 *
 * CP-stm-078 §4.2: with `renderInFull` (a stored start block), every selected entry is rendered
 * with its full content — never skipped, referenced or delta-marked — while the delivery
 * category is still decided by the same check: an entry the session was given before counts as
 * a reintroduction. CP-stm-085 removes strength/access credit from every start category.
 */
function applyReintroduction(
  db: Database,
  selected: BudgetCandidate[],
  sessionId: string | null,
  projectName: string,
  renderInFull = false,
): InjectionEntry[] {
  const entries: InjectionEntry[] = [];

  for (const candidate of selected) {
    assertActiveEntryType(candidate.type, 'entry_id');

    // If we have a session, check reintroduction
    let reintroDecision: 'INJECT_FULL' | 'SKIP' | 'INJECT_REFERENCE' | 'INJECT_DELTA' = 'INJECT_FULL';
    if (sessionId) {
      const contentHash = computeContentHash(candidate.content);
      // Get the rowid for the entry
      const rowIdResult = db.query<{ id: number; type: string }, [string]>(
        'SELECT id, type FROM state_entries WHERE entry_id = ?'
      ).get(candidate.entry_id);

      if (rowIdResult) {
        assertActiveEntryType(rowIdResult.type, 'entry_id');
        const reintro = checkReintroduction(db, rowIdResult.id, sessionId, contentHash);
        if (reintro.decision === 'SKIP' && !renderInFull) {
          continue; // Skip this entry — already in context
        }
        reintroDecision = reintro.decision;
      }
    }

    // CP-stm-078 §4.2: a stored start renders every entry in full; the category stays.
    if (renderInFull && reintroDecision !== 'INJECT_FULL') {
      entries.push({
        entry_id: candidate.entry_id,
        type: candidate.type as EntryType,
        section: candidate.section,
        title: candidate.title,
        content: candidate.content,
        confidence: candidate.confidence,
        epistemic_status: candidate.epistemic_status as EpistemicStatus,
        compact_summary: candidate.compact_summary,
        compact_summary_source: candidate.compact_summary_source,
        relevance_score: candidate.relevance_score,
        injection_reason: 'start_full_render',
        canonical_hash: computeContentHash(candidate.content),
        injection_type: 'reintroduction',
        observed_revision: computeObservedRevision(candidate.content, candidate.epistemic_status, null),
      });
      continue;
    }

    // FIX-V2: Compute canonical hash from raw content BEFORE reintroduction transforms
    const canonicalHash = computeContentHash(candidate.content);

    // FIX-M-REINTRO: Differentiate content based on reintroduction decision
    let injectedContent: string;
    let injectionReason: string;
    // FIX-V3: Track injection_type for injection_log
    let injectionType: 'initial' | 'reintroduction' = 'initial';

    switch (reintroDecision) {
      case 'INJECT_REFERENCE':
        // Brief reference — entry was previously injected, same content, but compacted out
        injectedContent = `[Previously injected — use sams_get_state ${displayEntryId(candidate.entry_id, projectName)} for current content]${candidate.title ? ` (${candidate.title})` : ''}${candidate.section ? ` [${candidate.section}]` : ''}`;
        injectionReason = 'reintroduction_reference';
        injectionType = 'reintroduction';
        break;
      case 'INJECT_DELTA':
        // Content has changed since last injection — flag as update, inject full content
        injectedContent = `[Updated since last injection]\n${candidate.content}`;
        injectionReason = 'reintroduction_delta';
        injectionType = 'reintroduction';
        break;
      case 'INJECT_FULL':
      default:
        injectedContent = candidate.content;
        injectionReason = candidate.relevance_score > 0.5 ? 'high_base_score' :
          candidate.relevance_score > 0.3 ? 'query_match' : 'recent_change';
        break;
    }

    entries.push({
      entry_id: candidate.entry_id,
      type: candidate.type as EntryType,
      section: candidate.section,
      title: candidate.title,
      content: injectedContent,
      confidence: candidate.confidence,
      epistemic_status: candidate.epistemic_status as EpistemicStatus,
      compact_summary: candidate.compact_summary,
      compact_summary_source: candidate.compact_summary_source,
      relevance_score: candidate.relevance_score,
      injection_reason: injectionReason,
      // FIX-V2: canonical hash from raw content for injection_log comparison
      canonical_hash: canonicalHash,
      // FIX-V3: track whether this is initial or reintroduction
      injection_type: injectionType,
      // CP-stm-078 §4.3: revision of the stored entry (the CTE selects only valid entries)
      observed_revision: computeObservedRevision(candidate.content, candidate.epistemic_status, null),
    });
  }

  return entries;
}

/**
 * Compute delta summary — entries changed since last session boundary (Step 10).
 */
function computeDelta(db: Database, since: string): DeltaSummary {
  const details: DeltaDetail[] = [];

  // New entries (created after boundary)
  const newEntries = db.query<{ id: number; entry_id: string; type: string; title: string | null; created_at: string }, [string]>(`
    SELECT id, entry_id, type, title, created_at
    FROM state_entries
    WHERE created_at > ? AND invalid_at IS NULL
      AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
    ORDER BY created_at DESC
  `).all(since).filter(e => isActiveEntryType(e.type));

  for (const e of newEntries) {
    details.push({
      entry_id: e.entry_id,
      change_type: 'NEW',
      type: e.type as EntryType,
      title: e.title,
      state_entry_id: e.id,
      event_at: e.created_at,
    });
  }

  // Updated entries (modified after boundary, but created before)
  const updatedEntries = db.query<{ id: number; entry_id: string; type: string; title: string | null; modified_at: string }, [string, string]>(`
    SELECT id, entry_id, type, title, modified_at
    FROM state_entries
    WHERE modified_at > ? AND created_at <= ? AND invalid_at IS NULL
      AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
    ORDER BY modified_at DESC
  `).all(since, since).filter(e => isActiveEntryType(e.type));

  for (const e of updatedEntries) {
    details.push({
      entry_id: e.entry_id,
      change_type: 'UPDATED',
      type: e.type as EntryType,
      title: e.title,
      state_entry_id: e.id,
      event_at: e.modified_at,
    });
  }

  // Retirement kind comes from the immediate route; only the current destination is named.
  const retiredEntries = db.query<{
    id: number; entry_id: string; type: string; title: string | null; invalid_at: string
  }, [string]>(`
    SELECT id, entry_id, type, title, invalid_at
    FROM state_entries
    WHERE invalid_at IS NOT NULL AND invalid_at > ?
      AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
    ORDER BY invalid_at DESC
  `).all(since).filter(e => isActiveEntryType(e.type));

  for (const e of retiredEntries) {
    const replacement = findReplacement(db, e.id);
    details.push({
      entry_id: e.entry_id,
      change_type: replacement.immediate?.via === 'supersede' ? 'SUPERSEDED'
        : replacement.immediate?.via === 'merge' ? 'MERGED' : 'INVALIDATED',
      type: e.type as EntryType,
      title: e.title,
      state_entry_id: e.id,
      event_at: e.invalid_at,
      immediate_replacement: replacement.immediate,
      current_replacement: replacement.current,
    });
  }
  details.sort((a, b) => {
    const time = (eventTimeMs(b.event_at) ?? -Infinity) - (eventTimeMs(a.event_at) ?? -Infinity);
    if (time !== 0 && !Number.isNaN(time)) return time;
    return a.entry_id < b.entry_id ? -1 : a.entry_id > b.entry_id ? 1 : 0;
  });

  return {
    since,
    new_entries: newEntries.length,
    updated_entries: updatedEntries.length,
    superseded_entries: details.filter(d => d.change_type === 'SUPERSEDED').length,
    merged_entries: details.filter(d => d.change_type === 'MERGED').length,
    invalidated_entries: details.filter(d => d.change_type === 'INVALIDATED').length,
    details,
  };
}

/**
 * Build the available-state index — unloaded entries for reference (Step 11).
 */
function buildAvailableStateIndex(
  allCandidates: BudgetCandidate[],
  selectedIds: Set<string>,
  tokenBudget: number,
): AvailableStateEntry[] {
  const index: AvailableStateEntry[] = [];
  let tokensUsed = 0;

  // Sort candidates by relevance_score DESC
  const unloaded = allCandidates
    .filter(c => isActiveEntryType(c.type) && !selectedIds.has(c.entry_id))
    .sort((a, b) => b.relevance_score - a.relevance_score);

  for (const candidate of unloaded) {
    const entryBase = {
      entry_id: candidate.entry_id,
      section: candidate.section,
      title: candidate.title,
      preview: candidate.content.slice(0, 100),
      estimated_tokens: candidate.estimated_tokens,
      staleness_days: null,
      relevance_score: candidate.relevance_score,
    };

    // Stage 1: Try with compact_summary (passthrough or agent-generated only — NOT extractive placeholders)
    // Extractive summaries render as title-only (Tier 3), so budgeting them at summary cost wastes index space
    const hasQualitySummary = candidate.compact_summary &&
      (candidate.compact_summary_source === 'content_passthrough' || candidate.compact_summary_source === 'agent_generated');
    if (hasQualitySummary) {
      const summaryTokens = Math.ceil(candidate.compact_summary!.length / 4) + 30;
      if (tokensUsed + summaryTokens <= tokenBudget) {
        index.push({
          ...entryBase,
          compact_summary: candidate.compact_summary,
          compact_summary_source: candidate.compact_summary_source,
        });
        tokensUsed += summaryTokens;
        continue;
      }
    }
    // Stage 2: Title-only fallback
    const titleTokens = 30;
    if (tokensUsed + titleTokens <= tokenBudget) {
      index.push({ ...entryBase, compact_summary: null, compact_summary_source: null });
      tokensUsed += titleTokens;
      continue;
    }
    // Stage 3: Neither fits — stop
    break;
  }

  return index;
}

/**
 * Log injections to injection_log (Step 12, §6.5).
 *
 * CP-stm-085 A7: delivery evidence only, never access/time/storage reinforcement.
 */
function logInjections(
  db: Database,
  tier1: InjectionEntry[],
  tier2: InjectionEntry[],
  sessionId: string,
  start?: StartSelection,
): void {
  const allEntries = [...tier1, ...tier2];
  const getRow = db.prepare<{ id: number; type: string }, [string]>(
    'SELECT id, type FROM state_entries WHERE entry_id = ?'
  );
  const resolvedRows = new Map<string, { id: number; type: string }>();

  // Preflight the complete batch before any log or reinforcement side effect.
  for (const entry of allEntries) {
    assertActiveEntryType(entry.type, 'entry_id');
    const row = getRow.get(entry.entry_id);
    assertActiveEntryType(row?.type, 'entry_id');
    resolvedRows.set(entry.entry_id, row!);
  }

  // CP-stm-078 §4.2/§4.5: a start's rows carry its notice key and revision and are NOT held
  // (still_in_context = 0, carrier_saved = 0) until the stored notice is confirmed — by the
  // writer's result or by reconciliation finding the key in saved history. An admission refused
  // before saving therefore never leaves held rows.
  const stmt = start
    ? (() => {
      const keyed = db.prepare(`
        INSERT INTO injection_log (
          session_id, state_entry_id, injection_type,
          injected_at, content_hash, still_in_context,
          notice_key, observed_revision, carrier_saved
        ) VALUES (?, ?, ?, datetime('now'), ?, 0, ?, ?, 0)
      `);
      return {
        run: (sid: string, id: number, type: string, hash: string, revision: string | undefined) =>
          keyed.run(sid, id, type, hash, start.noticeKey, revision ?? null),
      };
    })()
    : (() => {
      const plain = db.prepare(`
        INSERT INTO injection_log (
          session_id, state_entry_id, injection_type,
          injected_at, content_hash, still_in_context
        ) VALUES (?, ?, ?, datetime('now'), ?, 1)
      `);
      return {
        run: (sid: string, id: number, type: string, hash: string, _revision: string | undefined) =>
          plain.run(sid, id, type, hash),
      };
    })();

  const writeBatch = db.transaction(() => {
    for (const entry of tier1) {
      const rowIdResult = resolvedRows.get(entry.entry_id)!;
      const contentHash = entry.canonical_hash ?? computeContentHash(entry.content);
      const injectionType = entry.injection_type ?? 'initial';
      stmt.run(sessionId, rowIdResult.id, injectionType, contentHash, entry.observed_revision);
    }

    for (const entry of tier2) {
      const rowIdResult = resolvedRows.get(entry.entry_id)!;
      const contentHash = entry.canonical_hash ?? computeContentHash(entry.content);
      const injectionType = entry.injection_type ?? 'initial';
      stmt.run(sessionId, rowIdResult.id, injectionType, contentHash, entry.observed_revision);
    }
  });

  writeBatch();
}

/**
 * Compute top tags across all scored candidates.
 */
function computeTopTags(candidates: BudgetCandidate[]): string {
  const tagCounts = new Map<string, number>();

  for (const c of candidates) {
    if (!isActiveEntryType(c.type)) continue;
    if (!c.tags) continue;
    try {
      const tags: string[] = JSON.parse(c.tags);
      for (const tag of tags) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
    } catch {
      // skip invalid JSON
    }
  }

  // Sort by count DESC, take top 20 (SPEC says 15-20)
  const sorted = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20);

  return sorted.map(([tag, count]) => `${tag}(${count})`).join(' ');
}
