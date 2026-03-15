/**
 * Module 6 — Stimulus Detection (§6.11.0, §6.11.1)
 *
 * Detects activation candidates via:
 * 1. Critical entry monitor (§6.11.0) — foundational/ALWAYS_LOADED changes
 * 2. FTS5 keyword matching with sliding window (§6.11.1)
 * 3. Subject-match structured queries (§6.11.1)
 *
 * ⚠ Sliding window — last 5 user messages, not just latest (HM-06-002)
 * ⚠ Critical entry monitor runs BEFORE standard activation (HM-06-003)
 * ⚠ Subject-match CANNOT trigger activation in trigger mode (HM-06-004, Decision 46)
 */

import { Database } from 'bun:sqlite';
import type { SessionContext, ActivationCandidate, EpistemicStatus } from '../types.js';
import { ACTIVATION_KEYWORD_WINDOW } from '../constants.js';
import { sanitizeFTS5Query, buildFTS5MatchExpr } from '../utils/fts5.js';

// ─── Internal Types ──────────────────────────────────────────

/** Raw candidate from FTS5/subject-match query, before scoring */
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
  match_sources: ('trigger' | 'keyword' | 'subject')[];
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

// ─── Sliding Window ─────────────────────────────────────────

/**
 * Build FTS5 MATCH expression from sliding window of recent user messages.
 *
 * Takes last ACTIVATION_KEYWORD_WINDOW messages, extracts terms,
 * deduplicates (newest-first priority), caps at ~100 terms,
 * and joins with OR for broad matching.
 *
 * §6.11.1: Cap at ~100 retained terms. Keep terms from most recent turns first.
 */
export function buildSlidingWindowQuery(messages: string[]): string {
  const window = messages.slice(-ACTIVATION_KEYWORD_WINDOW);

  // Extract terms from each message, newest first for cap priority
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

  // Cap at ~100 terms (§6.11.1)
  const capped = allTerms.slice(0, 100);
  if (capped.length === 0) return '';

  // buildFTS5MatchExpr applies final sanitization and joins with OR
  return buildFTS5MatchExpr(capped);
}

// ─── Stimulus Detection ─────────────────────────────────────

/**
 * Detect stimulus candidates via FTS5 keyword matching and subject-match.
 *
 * Process (§6.11.1):
 * 1. Build FTS5 query from sliding window
 * 2. Query state_entries_fts with awareness gate (version-change exception)
 * 3. Find subject_id mentions in message text → structured subject query
 * 4. Deduplicate, compute trigger_match and subject_match per candidate
 * 5. Return merged candidate set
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

  // ─── Step 1: FTS5 candidates ──────────────────────
  // Awareness gate with version-change exception:
  // Entries with still_in_context=1 are excluded UNLESS content_hash changed
  const ftsSQL = `
    SELECT se.id, se.entry_id, se.title, se.type, se.content, se.compact_summary,
           se.triggers, se.tags, se.section,
           se.confidence, se.epistemic_status, se.injection_priority,
           se.subject_type, se.subject_id,
           bm25(state_entries_fts, 5.0, 0.5, 2.0, 3.0, 4.0) AS fts_rank
    FROM state_entries_fts
    JOIN state_entries se ON se.id = state_entries_fts.rowid
    WHERE state_entries_fts MATCH ?
      AND se.invalid_at IS NULL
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
    // FTS5 query parsing error — return empty (fail-safe)
    ftsRows = [];
  }

  // Build candidate map keyed by internal id for deduplication
  const candidateMap = new Map<number, { row: CandidateRow; sources: Set<string> }>();

  for (const row of ftsRows) {
    candidateMap.set(row.id, { row, sources: new Set(['keyword']) });
  }

  // ─── Step 2: Subject-match candidates ─────────────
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

    for (const row of subjectRows) {
      if (candidateMap.has(row.id)) {
        candidateMap.get(row.id)!.sources.add('subject');
      } else {
        candidateMap.set(row.id, { row, sources: new Set(['subject']) });
      }
    }
  }

  // ─── Step 3: Compute trigger_match and subject_match ─
  const candidates: StimulusCandidate[] = [];

  for (const [, { row, sources }] of candidateMap) {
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
      match_sources: Array.from(sources) as ('trigger' | 'keyword' | 'subject')[],
    });
  }

  return candidates;
}

// ─── Subject Detection ──────────────────────────────────────

/**
 * Find subjects mentioned in message text by checking all known subject_ids.
 * Case-insensitive substring match (§6.11.1).
 */
function findSubjectsInText(
  db: Database,
  messageTextLower: string,
): { subject_type: string; subject_id: string }[] {
  const rows = db.prepare(`
    SELECT DISTINCT subject_type, subject_id FROM state_entries
    WHERE subject_id IS NOT NULL AND invalid_at IS NULL
      AND epistemic_status NOT IN ('eliminated', 'superseded')
  `).all() as { subject_type: string; subject_id: string }[];

  return rows.filter(r => messageTextLower.includes(r.subject_id.toLowerCase()));
}

// ─── Trigger Matching ───────────────────────────────────────

/**
 * Check if any explicit trigger phrase matches message text.
 *
 * §6.11.2: Parse triggers as JSON array. For each trigger phrase,
 * perform case-insensitive substring match against message text.
 *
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
 *
 * Runs on every activation check, BEFORE standard stimulus detection.
 * Surfaces foundational and ALWAYS_LOADED entries that have been
 * modified since last_critical_check_at.
 *
 * These bypass activation threshold scoring — they are structurally
 * critical by classification (HM-06-003).
 */
export function checkCriticalEntries(
  db: Database,
  sessionState: SessionContext,
): ActivationCandidate[] {
  const lastCheck = sessionState.last_critical_check_at || sessionState.last_activity_at;

  const sql = `
    SELECT se.id, se.entry_id, se.title, se.type, se.compact_summary,
           se.content, se.foundational, se.injection_priority,
           se.created_at, se.modified_at, se.confidence, se.epistemic_status
    FROM state_entries se
    WHERE (se.foundational = 1 OR se.injection_priority = 'ALWAYS_LOADED')
      AND se.modified_at > ?
      AND se.invalid_at IS NULL
      AND se.epistemic_status NOT IN ('eliminated', 'superseded')
      AND NOT EXISTS (
        SELECT 1 FROM injection_log il
        WHERE il.session_id = ?
          AND il.state_entry_id = se.id
          AND il.still_in_context = 1
          AND (se.content_hash IS NULL OR il.content_hash = se.content_hash)
      )
    ORDER BY se.modified_at DESC
    LIMIT 5
  `;

  const rows = db.prepare(sql).all(lastCheck, sessionState.session_id) as CriticalRow[];

  return rows.map(row => ({
    entry_id: row.entry_id,
    title: row.title,
    type: row.type,
    content: row.content,
    compact_summary: row.compact_summary,
    confidence: row.confidence,
    activation_score: 1.0, // Critical entries bypass scoring threshold
    effective_activation: 1.0,
    match_sources: ['trigger' as const],
  }));
}
