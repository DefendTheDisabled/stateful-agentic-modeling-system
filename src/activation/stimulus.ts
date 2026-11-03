/**
 * Module 6 — Stimulus Detection (§6.11.0, §6.11.1)
 *
 * CP-016: Turn-scoped extraction from multiple sources with tiered term priority.
 * Detects activation candidates via:
 * 1. Critical entry monitor (§6.11.0) — foundational/ALWAYS_LOADED changes
 * 2. FTS5 keyword matching with tiered terms from Turn window (§6.11.1)
 * 3. Semantic detection via direct embedQuery + vec0 search (§6.11.1)
 * 4. Subject-match structured queries (§6.11.1)
 *
 * ⚠ Sliding window — last 5 TURNS (not just user messages) (CP-016, HM-06-002)
 * ⚠ Critical entry monitor runs BEFORE standard activation (HM-06-003)
 * ⚠ Subject-match CANNOT trigger activation in trigger mode (Decision 46)
 * ⚠ Semantic path uses embedQuery() with search_query: prefix (not session index reuse)
 */

import { Database } from 'bun:sqlite';
import type {
  SessionContext,
  ActivationCandidate,
  EpistemicStatus,
  EmbeddingProvider,
  Turn,
  ActivationMode,
} from '../types.js';
import { ENTRY_TYPES, isActiveEntryType } from '../types.js';
import {
  ACTIVATION_KEYWORD_WINDOW,
  SEMANTIC_CANDIDATE_LIMIT,
  SEMANTIC_COSINE_THRESHOLD,
  DEFAULT_ACTIVATION_READ_TOOLS,
  FTS5_WEIGHTS,
} from '../constants.js';
import { sanitizeFTS5Query, buildFTS5MatchExpr } from '../utils/fts5.js';
import { samsDebug } from '../core/debug.js';
import { queryVector } from '../embedding/query.js';
import { eligibleRowidsSql } from '../embedding/vector-space.js';
import { searchMeaningVerdict } from '../core/search-scope.js';
import { withSearchReadSnapshot } from '../read/search-experiment.js';
import { meaningfulCriticalChangeSql } from './critical-change.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

// ─── Internal Types ──────────────────────────────────────────

/** Raw candidate from FTS5/semantic/subject-match query, before scoring */
export interface StimulusCandidate {
  id: number;
  entry_id: string;
  title: string | null;
  type: string;
  content: string;
  compact_summary: string | null;
  triggers: string | null;
  tags: string | null;
  section: string | null;
  confidence: number;
  epistemic_status: EpistemicStatus;
  injection_priority: string;
  subject_type: string | null;
  subject_id: string | null;
  fts_rank: number;
  /** 1.0 if any explicit trigger phrase matches, 0.0 otherwise */
  trigger_match: number;
  /** true if subject_id appears as substring in stimulus text */
  subject_match: boolean;
  /** Cosine similarity from semantic detection (0.0 if not from semantic path) */
  cosine_similarity: number;
  match_sources: ('trigger' | 'keyword' | 'semantic' | 'subject')[];
}

/** Row shape from FTS5 and subject-match queries */
interface CandidateRow {
  id: number;
  entry_id: string;
  title: string | null;
  type: string;
  content: string;
  compact_summary: string | null;
  triggers: string | null;
  tags: string | null;
  section: string | null;
  confidence: number;
  epistemic_status: string;
  injection_priority: string;
  subject_type: string | null;
  subject_id: string | null;
  fts_rank: number;
}

/** Row shape from semantic detection query */
interface SemanticRow {
  id: number;
  entry_id: string;
  title: string | null;
  type: string;
  content: string;
  compact_summary: string | null;
  triggers: string | null;
  tags: string | null;
  section: string | null;
  confidence: number;
  epistemic_status: string;
  injection_priority: string;
  subject_type: string | null;
  subject_id: string | null;
  cosine_similarity: number;
}

/** Row shape from critical entry query */
interface CriticalRow {
  id: number;
  entry_id: string;
  title: string | null;
  type: string;
  compact_summary: string | null;
  content: string;
  foundational: number;
  injection_priority: string;
  created_at: string;
  modified_at: string;
  confidence: number;
  epistemic_status: string;
}

// ─── SAMS Marker Stripping ──────────────────────────────────

/**
 * Strip SAMS injection markers from text to prevent feedback loops (§6.11.1).
 * Removes any paired <sams:*>...</sams:*> block, including its content.
 */
export function stripSAMSMarkers(text: string): string {
  return text.replace(/<sams:\w+[^>]*>[\s\S]*?<\/sams:\w+>/g, '');
}

// ─── Tiered Term Extraction ─────────────────────────────────

const TERM_CAP = 100;

/**
 * Extract terms from Turn array using tiered priority (§6.11.1, CP-016).
 *
 * Tier 1: User messages + tool call arguments (highest intent)
 * Tier 2: Assistant prose
 * Tier 3: Read-type tool outputs (fill remaining)
 *
 * Terms are deduplicated and capped at TERM_CAP (100).
 * Newest turns fill first within each tier.
 */
export function extractTieredTerms(turns: Turn[]): Set<string> {
  const terms = new Set<string>();
  const recentTurns = turns.slice(-ACTIVATION_KEYWORD_WINDOW);

  // Tier 1: User messages + tool call arguments
  for (let i = recentTurns.length - 1; i >= 0; i--) {
    const turn = recentTurns[i];
    addTermsFromText(turn.userMessage, terms);
    if (terms.size >= TERM_CAP) break;
    for (const args of turn.toolCallArgs) {
      addTermsFromText(args, terms);
      if (terms.size >= TERM_CAP) break;
    }
    if (terms.size >= TERM_CAP) break;
  }

  // Tier 2: Assistant prose
  if (terms.size < TERM_CAP) {
    for (let i = recentTurns.length - 1; i >= 0; i--) {
      const turn = recentTurns[i];
      for (const prose of turn.assistantProse) {
        addTermsFromText(prose, terms);
        if (terms.size >= TERM_CAP) break;
      }
      if (terms.size >= TERM_CAP) break;
    }
  }

  // Tier 3: Read-type tool outputs (fill remaining)
  if (terms.size < TERM_CAP) {
    for (let i = recentTurns.length - 1; i >= 0; i--) {
      const turn = recentTurns[i];
      for (const output of turn.readToolOutputs) {
        addTermsFromText(output, terms);
        if (terms.size >= TERM_CAP) break;
      }
      if (terms.size >= TERM_CAP) break;
    }
  }

  return terms;
}

/**
 * Extract individual terms from text and add to the terms set (up to TERM_CAP).
 * Applies FTS5 sanitization and stop word removal.
 */
function addTermsFromText(text: string, terms: Set<string>): void {
  if (!text || text.length < 10) return;
  const sanitized = sanitizeFTS5Query(text);
  if (!sanitized) return;
  const rawTerms = sanitized.split(' OR ').map(t => t.trim()).filter(t => t.length > 0);
  for (const term of rawTerms) {
    if (terms.size >= TERM_CAP) break;
    const lower = term.toLowerCase();
    if (!terms.has(lower)) {
      terms.add(lower);
    }
  }
}

// ─── Legacy Sliding Window (backward compat) ────────────────

/**
 * Build FTS5 MATCH expression from sliding window of recent user messages.
 * LEGACY: Maintained for backward compatibility with existing callers.
 * New code should use extractTieredTerms() with Turn[].
 */
export function buildSlidingWindowQuery(messages: string[]): string {
  const window = messages.slice(-ACTIVATION_KEYWORD_WINDOW);
  const allTerms: string[] = [];
  const seen = new Set<string>();

  for (let i = window.length - 1; i >= 0; i--) {
    const sanitized = sanitizeFTS5Query(window[i]);
    if (!sanitized) continue;
    const terms = sanitized.split(' OR ').map(t => t.trim()).filter(t => t.length > 0);
    for (const term of terms) {
      const lower = term.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        allTerms.push(term);
      }
    }
  }

  const capped = allTerms.slice(0, 100);
  if (capped.length === 0) return '';
  return buildFTS5MatchExpr(capped);
}

// ─── Stimulus Text Construction ─────────────────────────────

/**
 * Build concatenated stimulus text from turns for trigger matching and subject detection.
 * Includes all text from all turns in window with SAMS markers stripped.
 */
export function buildStimulusText(turns: Turn[]): string {
  const recentTurns = turns.slice(-ACTIVATION_KEYWORD_WINDOW);
  const parts: string[] = [];
  for (const turn of recentTurns) {
    if (turn.userMessage) parts.push(stripSAMSMarkers(turn.userMessage));
    for (const args of turn.toolCallArgs) parts.push(args);
    for (const prose of turn.assistantProse) parts.push(stripSAMSMarkers(prose));
    for (const output of turn.readToolOutputs) {
      // Only include first 500 chars of each output to prevent over-dilution
      parts.push(stripSAMSMarkers(output).slice(0, 500));
    }
  }
  return parts.join(' ');
}

/**
 * Build bounded stimulus text from the CURRENT turn only for semantic embedding (§6.11.1).
 * Does NOT include read-tool outputs (they're handled by FTS5 Tier 3).
 */
export function buildCurrentTurnStimulusText(turns: Turn[]): string {
  if (turns.length === 0) return '';
  const current = turns[turns.length - 1];
  const parts: string[] = [];
  if (current.userMessage) parts.push(stripSAMSMarkers(current.userMessage));
  for (const args of current.toolCallArgs) parts.push(args);
  for (const prose of current.assistantProse) parts.push(stripSAMSMarkers(prose));
  return parts.join(' ');
}

// ─── Stimulus Detection ─────────────────────────────────────

/**
 * Detect stimulus candidates via FTS5 keyword matching, semantic matching, and subject-match.
 * CP-016: Turn-scoped extraction with tiered terms and dual detection paths.
 *
 * Process (§6.11.1):
 * 1. Extract tiered terms from Turn window → build FTS5 query
 * 2. Query state_entries_fts with awareness gate
 * 3. If semantic mode: embed current turn stimulus → vec0 nearest neighbors
 * 4. Find subject_id mentions in stimulus text → structured subject query
 * 5. Deduplicate, compute trigger_match and subject_match per candidate
 * 6. Return merged candidate set
 */
export async function detectStimulusFromTurns(
  db: Database,
  turns: Turn[],
  sessionState: SessionContext,
  embeddingProvider: EmbeddingProvider | null,
  activationMode: ActivationMode,
): Promise<StimulusCandidate[]> {
  if (turns.length === 0) return [];

  // Build tiered terms for FTS5
  const termSet = extractTieredTerms(turns);
  const termsArray = Array.from(termSet);
  const ftsQuery = termsArray.length > 0 ? buildFTS5MatchExpr(termsArray) : '';

  // Build stimulus text for trigger/subject matching
  const stimulusText = buildStimulusText(turns);
  const stimulusTextLower = stimulusText.toLowerCase();

  if (!ftsQuery && !embeddingProvider) return [];

  // ─── Path 1: FTS5 candidates ──────────────────────
  const candidateMap = new Map<number, { row: CandidateRow; sources: Set<string>; cosineSim: number }>();

  if (ftsQuery) {
    const ftsSQL = `
      SELECT se.id, se.entry_id, se.title, se.type, se.content, se.compact_summary,
             se.triggers, se.tags, se.section,
             se.confidence, se.epistemic_status, se.injection_priority,
             se.subject_type, se.subject_id,
             bm25(state_entries_fts, ${FTS5_WEIGHTS.title}, ${FTS5_WEIGHTS.content}, ${FTS5_WEIGHTS.section}, ${FTS5_WEIGHTS.tags}, ${FTS5_WEIGHTS.triggers}) AS fts_rank
      FROM state_entries_fts
      JOIN state_entries se ON se.id = state_entries_fts.rowid
      WHERE state_entries_fts MATCH ?
        AND se.invalid_at IS NULL
        AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
        AND se.injection_priority IN ('ALWAYS_LOADED', 'SEARCH_AVAILABLE')
        AND se.epistemic_status NOT IN ('eliminated', 'superseded')
        AND NOT EXISTS (
          SELECT 1 FROM injection_log il
          WHERE il.session_id = ?
            AND il.state_entry_id = se.id
            AND il.still_in_context = 1
            AND (se.content_hash IS NULL OR il.content_hash = se.content_hash)
        )
      ORDER BY fts_rank
      LIMIT 20
    `;

    let ftsRows: CandidateRow[];
    try {
      ftsRows = db.prepare(ftsSQL).all(ftsQuery, sessionState.session_id) as CandidateRow[];
    } catch (err) {
      samsDebug.warn('activation', 'FTS5 stimulus query failed — skipping keyword candidates', {
        error: err instanceof Error ? err.message : String(err),
      });
      ftsRows = [];
    }

    for (const row of ftsRows.filter(row => isActiveEntryType(row.type))) {
      candidateMap.set(row.id, { row, sources: new Set(['keyword']), cosineSim: 0.0 });
    }
  }

  // ─── Path 2: Semantic candidates (hybrid/semantic modes) ──
  if (embeddingProvider && (activationMode === 'hybrid' || activationMode === 'semantic')) {
    const currentTurnText = buildCurrentTurnStimulusText(turns);
    if (currentTurnText.length >= 10) {
      try {
        const query = await queryVector(embeddingProvider, currentTurnText, 'activation');
        const embedding = query.vector;
        if (embedding) {
          const alreadyFoundIds = Array.from(candidateMap.keys());
          const excludeIds = alreadyFoundIds.length > 0 ? alreadyFoundIds.join(',') : '-1';

          const semanticSQL = (eligibleSql: string) => `
            SELECT se.id, se.entry_id, se.title, se.type, se.content, se.compact_summary,
                   se.triggers, se.tags, se.section,
                   se.confidence, se.epistemic_status, se.injection_priority,
                   se.subject_type, se.subject_id,
                   1.0 - vec_distance_cosine(vse.content_embedding, ?) AS cosine_similarity
            FROM vec_state_entries vse
            JOIN state_entries se ON se.id = vse.rowid
             WHERE se.invalid_at IS NULL
               AND vse.rowid IN (${eligibleSql})
              AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
              AND se.injection_priority IN ('ALWAYS_LOADED', 'SEARCH_AVAILABLE')
              AND se.epistemic_status NOT IN ('eliminated', 'superseded')
              AND se.id NOT IN (${excludeIds})
              AND NOT EXISTS (
                SELECT 1 FROM injection_log il
                WHERE il.session_id = ?
                  AND il.state_entry_id = se.id
                  AND il.still_in_context = 1
                  AND (se.content_hash IS NULL OR il.content_hash = se.content_hash)
              )
            ORDER BY vec_distance_cosine(vse.content_embedding, ?)
            LIMIT ?
          `;

          try {
            const semanticRows = withSearchReadSnapshot(db, () => {
              if (!searchMeaningVerdict(db, 'vec_state_entries', query.space, embedding.length).usable) return [];
              const eligible = eligibleRowidsSql(db, 'vec_state_entries', query.space);
              return db.prepare(semanticSQL(eligible.sql)).all(
                embedding, ...eligible.params as any[], sessionState.session_id, embedding, SEMANTIC_CANDIDATE_LIMIT,
              ) as SemanticRow[];
            });

            for (const row of semanticRows.filter(row => isActiveEntryType(row.type))) {
              if (row.cosine_similarity >= SEMANTIC_COSINE_THRESHOLD) {
                if (candidateMap.has(row.id)) {
                  candidateMap.get(row.id)!.sources.add('semantic');
                  candidateMap.get(row.id)!.cosineSim = row.cosine_similarity;
                } else {
                  candidateMap.set(row.id, {
                    row: { ...row, fts_rank: 0.0 },
                    sources: new Set(['semantic']),
                    cosineSim: row.cosine_similarity,
                  });
                }
              }
            }
          } catch (err) {
            samsDebug.warn('activation', 'vec0 semantic query failed — skipping semantic candidates', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } catch (err) {
        // Embedding failed — skip semantic path gracefully
        samsDebug.warn('activation', 'Embedding query failed — skipping semantic candidates', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // ─── Path 3: Subject-match candidates ─────────────
  const detectedSubjects = findSubjectsInText(db, stimulusTextLower);
  const allExistingIds = Array.from(candidateMap.keys());
  const excludeSubjectIds = allExistingIds.length > 0 ? allExistingIds.join(',') : '-1';

  for (const { subject_type, subject_id } of detectedSubjects) {
    const subjectSQL = `
      SELECT se.id, se.entry_id, se.title, se.type, se.content, se.compact_summary,
             se.triggers, se.tags, se.section,
             se.confidence, se.epistemic_status, se.injection_priority,
             se.subject_type, se.subject_id,
             0.0 AS fts_rank
      FROM state_entries se
      WHERE se.subject_type = ?
        AND se.subject_id = ?
        AND se.invalid_at IS NULL
        AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
        AND se.injection_priority IN ('ALWAYS_LOADED', 'SEARCH_AVAILABLE')
        AND se.epistemic_status NOT IN ('eliminated', 'superseded')
        AND se.id NOT IN (${excludeSubjectIds})
        AND NOT EXISTS (
          SELECT 1 FROM injection_log il
          WHERE il.session_id = ?
            AND il.state_entry_id = se.id
            AND il.still_in_context = 1
            AND (se.content_hash IS NULL OR il.content_hash = se.content_hash)
        )
      LIMIT 10
    `;

    const subjectRows = db.prepare(subjectSQL).all(
      subject_type, subject_id, sessionState.session_id,
    ) as CandidateRow[];

    for (const row of subjectRows.filter(row => isActiveEntryType(row.type))) {
      if (candidateMap.has(row.id)) {
        candidateMap.get(row.id)!.sources.add('subject');
      } else {
        candidateMap.set(row.id, { row, sources: new Set(['subject']), cosineSim: 0.0 });
      }
    }
  }

  // ─── Compute trigger_match and subject_match ──────
  const candidates: StimulusCandidate[] = [];

  for (const [, { row, sources, cosineSim }] of candidateMap) {
    if (!isActiveEntryType(row.type)) continue;
    const triggerMatch = checkTriggerMatch(row.triggers, stimulusTextLower);
    const subjectMatch = row.subject_id
      ? stimulusTextLower.includes(row.subject_id.toLowerCase())
      : false;

    if (triggerMatch > 0) sources.add('trigger');
    if (subjectMatch) sources.add('subject');

    candidates.push({
      id: row.id,
      entry_id: row.entry_id,
      title: row.title,
      type: row.type,
      content: row.content,
      compact_summary: row.compact_summary,
      triggers: row.triggers,
      tags: row.tags,
      section: row.section,
      confidence: row.confidence,
      epistemic_status: row.epistemic_status as EpistemicStatus,
      injection_priority: row.injection_priority,
      subject_type: row.subject_type,
      subject_id: row.subject_id,
      fts_rank: row.fts_rank,
      trigger_match: triggerMatch,
      subject_match: subjectMatch,
      cosine_similarity: cosineSim,
      match_sources: Array.from(sources) as ('trigger' | 'keyword' | 'semantic' | 'subject')[],
    });
  }

  samsDebug.debug('activation', 'Stimulus detection complete', { mode: activationMode, ftsTerms: termsArray.length, ftsHits: candidates.filter(c => c.match_sources.includes('keyword')).length, semanticHits: candidates.filter(c => c.match_sources.includes('semantic')).length, subjectHits: detectedSubjects.length, triggerMatches: candidates.filter(c => c.trigger_match > 0).length, totalCandidates: candidates.length });

  return candidates;
}

/**
 * Legacy detectStimulus — takes string[] messages instead of Turn[].
 * Maintained for backward compatibility with existing callers (engine.ts).
 * Creates synthetic turns from user messages only.
 */
export function detectStimulus(
  db: Database,
  messages: string[],
  sessionState: SessionContext,
): StimulusCandidate[] {
  const ftsQuery = buildSlidingWindowQuery(messages);
  if (!ftsQuery) return [];

  const messageText = messages.join(' ');
  const messageTextLower = messageText.toLowerCase();

  // FTS5 candidates
  const ftsSQL = `
    SELECT se.id, se.entry_id, se.title, se.type, se.content, se.compact_summary,
           se.triggers, se.tags, se.section,
           se.confidence, se.epistemic_status, se.injection_priority,
           se.subject_type, se.subject_id,
           bm25(state_entries_fts, ${FTS5_WEIGHTS.title}, ${FTS5_WEIGHTS.content}, ${FTS5_WEIGHTS.section}, ${FTS5_WEIGHTS.tags}, ${FTS5_WEIGHTS.triggers}) AS fts_rank
    FROM state_entries_fts
    JOIN state_entries se ON se.id = state_entries_fts.rowid
    WHERE state_entries_fts MATCH ?
      AND se.invalid_at IS NULL
      AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
      AND se.injection_priority IN ('ALWAYS_LOADED', 'SEARCH_AVAILABLE')
      AND se.epistemic_status NOT IN ('eliminated', 'superseded')
      AND NOT EXISTS (
        SELECT 1 FROM injection_log il
        WHERE il.session_id = ?
          AND il.state_entry_id = se.id
          AND il.still_in_context = 1
          AND (se.content_hash IS NULL OR il.content_hash = se.content_hash)
      )
    ORDER BY fts_rank
    LIMIT 20
  `;

  let ftsRows: CandidateRow[];
  try {
    ftsRows = db.prepare(ftsSQL).all(ftsQuery, sessionState.session_id) as CandidateRow[];
  } catch {
    ftsRows = [];
  }

  const candidateMap = new Map<number, { row: CandidateRow; sources: Set<string> }>();
  for (const row of ftsRows.filter(row => isActiveEntryType(row.type))) {
    candidateMap.set(row.id, { row, sources: new Set(['keyword']) });
  }

  // Subject-match candidates
  const detectedSubjects = findSubjectsInText(db, messageTextLower);
  for (const { subject_type, subject_id } of detectedSubjects) {
    const subjectSQL = `
      SELECT se.id, se.entry_id, se.title, se.type, se.content, se.compact_summary,
             se.triggers, se.tags, se.section,
             se.confidence, se.epistemic_status, se.injection_priority,
             se.subject_type, se.subject_id,
             0.0 AS fts_rank
      FROM state_entries se
      WHERE se.subject_type = ?
        AND se.subject_id = ?
        AND se.invalid_at IS NULL
        AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
        AND se.injection_priority IN ('ALWAYS_LOADED', 'SEARCH_AVAILABLE')
        AND se.epistemic_status NOT IN ('eliminated', 'superseded')
        AND NOT EXISTS (
          SELECT 1 FROM injection_log il
          WHERE il.session_id = ?
            AND il.state_entry_id = se.id
            AND il.still_in_context = 1
            AND (se.content_hash IS NULL OR il.content_hash = se.content_hash)
        )
      LIMIT 10
    `;

    const subjectRows = db.prepare(subjectSQL).all(
      subject_type, subject_id, sessionState.session_id,
    ) as CandidateRow[];

    for (const row of subjectRows.filter(row => isActiveEntryType(row.type))) {
      if (candidateMap.has(row.id)) {
        candidateMap.get(row.id)!.sources.add('subject');
      } else {
        candidateMap.set(row.id, { row, sources: new Set(['subject']) });
      }
    }
  }

  // Compute trigger_match and subject_match
  const candidates: StimulusCandidate[] = [];
  for (const [, { row, sources }] of candidateMap) {
    if (!isActiveEntryType(row.type)) continue;
    const triggerMatch = checkTriggerMatch(row.triggers, messageTextLower);
    const subjectMatch = row.subject_id
      ? messageTextLower.includes(row.subject_id.toLowerCase())
      : false;

    if (triggerMatch > 0) sources.add('trigger');
    if (subjectMatch) sources.add('subject');

    candidates.push({
      id: row.id,
      entry_id: row.entry_id,
      title: row.title,
      type: row.type,
      content: row.content,
      compact_summary: row.compact_summary,
      triggers: row.triggers,
      tags: row.tags,
      section: row.section,
      confidence: row.confidence,
      epistemic_status: row.epistemic_status as EpistemicStatus,
      injection_priority: row.injection_priority,
      subject_type: row.subject_type,
      subject_id: row.subject_id,
      fts_rank: row.fts_rank,
      trigger_match: triggerMatch,
      subject_match: subjectMatch,
      cosine_similarity: 0.0,
      match_sources: Array.from(sources) as ('trigger' | 'keyword' | 'semantic' | 'subject')[],
    });
  }

  return candidates;
}

// ─── Subject Detection ──────────────────────────────────────

function findSubjectsInText(
  db: Database,
  messageTextLower: string,
): { subject_type: string; subject_id: string }[] {
  const rows = db.prepare(`
    SELECT DISTINCT subject_type, subject_id, type FROM state_entries
    WHERE subject_id IS NOT NULL AND invalid_at IS NULL
      AND type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
      AND epistemic_status NOT IN ('eliminated', 'superseded')
  `).all() as { subject_type: string; subject_id: string; type: string }[];

  const activeSubjects = rows
    .filter(r => isActiveEntryType(r.type))
    .filter(r => messageTextLower.includes(r.subject_id.toLowerCase()))
    .map(({ subject_type, subject_id }) => ({ subject_type, subject_id }));

  // Selecting raw type for runtime validation can duplicate a subject shared by active types.
  return [...new Map(
    activeSubjects.map(subject => [`${subject.subject_type}\0${subject.subject_id}`, subject]),
  ).values()];
}

// ─── Trigger Matching ───────────────────────────────────────

/**
 * Check if any explicit trigger phrase matches message text.
 * §6.11.2: Parse triggers as JSON array. For each trigger phrase,
 * perform case-insensitive substring match against stimulus text.
 * @returns 1.0 if any trigger matches, 0.0 otherwise
 */
export function checkTriggerMatch(triggersJson: string | null, messageTextLower: string): number {
  if (!triggersJson) return 0.0;

  try {
    const triggers = JSON.parse(triggersJson) as unknown;
    if (!Array.isArray(triggers)) return 0.0;

    for (const trigger of triggers) {
      if (typeof trigger === 'string' && trigger.length > 0) {
        if (messageTextLower.includes(trigger.toLowerCase())) {
          return 1.0;
        }
      }
    }
  } catch {
    // Invalid JSON — no trigger match
  }

  return 0.0;
}

// ─── Critical Entry Monitor ─────────────────────────────────

/**
 * Check for foundational entries changed since last check (§6.11.0).
 * Runs on every activation check, BEFORE standard stimulus detection.
 */
export function checkCriticalEntries(
  db: Database,
  sessionState: SessionContext,
): ActivationCandidate[] {
  // CP-047 Rev 3 (audit fix): normalize to SQLite space-format before the lexical `modified_at > ?`.
  // last_activity_at is stored ISO-'T' (session.ts) while state_entries.modified_at is space-format
  // (datetime('now')); a cross-format compare (space 0x20 < 'T' 0x54) mis-sorts same-day entries on
  // the first/fallback check (before the engine writes a space-format cursor), silently missing them.
  const lastCheck = (sessionState.last_critical_check_at || sessionState.last_activity_at).replace('T', ' ');

  const sql = `
    SELECT se.id, se.entry_id, se.title, se.type, se.compact_summary,
           se.content, se.foundational, se.injection_priority,
           se.created_at, se.modified_at, se.confidence, se.epistemic_status
    FROM state_entries se
    WHERE (se.foundational = 1 OR se.injection_priority = 'ALWAYS_LOADED')
      AND se.modified_at > $last_check
      AND se.invalid_at IS NULL
      AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
      AND se.epistemic_status NOT IN ('eliminated', 'superseded')
      AND (
        EXISTS (
          SELECT 1 FROM injection_log told
          WHERE told.session_id = $session_id AND told.state_entry_id = se.id
            AND (told.still_in_context = 1 OR told.carrier_saved = 1
              OR (told.notice_key IS NULL AND told.carrier_message_id IS NULL))
        )
        OR ${meaningfulCriticalChangeSql('se', 'datetime($last_check)')}
      )
      AND NOT EXISTS (
        SELECT 1 FROM injection_log il
        WHERE il.session_id = $session_id
          AND il.state_entry_id = se.id
          AND il.still_in_context = 1
          AND (se.content_hash IS NULL OR il.content_hash = se.content_hash)
      )
    ORDER BY se.modified_at DESC
    LIMIT 5
  `;

  const rows = db.prepare(sql).all({ $last_check: lastCheck, $session_id: sessionState.session_id }) as CriticalRow[];

  return rows.filter(row => isActiveEntryType(row.type)).map(row => ({
    entry_id: row.entry_id,
    title: row.title,
    type: row.type,
    content: row.content,
    compact_summary: row.compact_summary,
    confidence: row.confidence,
    activation_score: 1.0,
    effective_activation: 1.0,
    match_sources: ['trigger' as const],
  }));
}

// ─── Activation Mode Resolution ─────────────────────────────

/**
 * Resolve the effective activation mode based on configuration, embedding availability,
 * and sqlite-vec availability (§6.11.1).
 * Graceful degradation: hybrid/semantic → trigger when embeddings OR vec0 unavailable.
 * Both are required for semantic queries to succeed.
 */
export function resolveActivationMode(
  configured: ActivationMode,
  embeddingAvailable: boolean,
  vecAvailable: boolean = true,
): ActivationMode {
  if (configured === 'disabled') return 'disabled';
  if ((configured === 'hybrid' || configured === 'semantic') && (!embeddingAvailable || !vecAvailable)) {
    return 'trigger';
  }
  return configured;
}
