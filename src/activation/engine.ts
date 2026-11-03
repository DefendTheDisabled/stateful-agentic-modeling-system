/**
 * Module 6 — Activation Engine (§6.11)
 *
 * Main orchestrator for mid-session proactive notification.
 * Runs on EVERY user message (except first per session).
 *
 * Flow:
 * 1. Role guard: only user messages trigger activation
 * 2. Short message guard: skip if < 10 characters
 * 3. Step 1 — Critical entry monitor (§6.11.0): runs when critical_monitor_enabled (default ON)
 * 4. Step 2 — If first message (not session_injected): return critical entries only
 * 5. Step 3a — Semantic activation (detect → score → gate): runs ONLY when activation_mode !== 'disabled'
 * 6. Step 3b — Assembly (always runs): merge critical + surviving → budget → format → log
 * 7. Performance guard: abort if > 200ms (§6.11.5)
 *
 * ⚠ CP-047 Rev 3: the critical monitor and semantic Mode 2 are decoupled. The whole engine
 *   returns early ONLY in the all-off quadrant (activation_mode 'disabled' AND
 *   critical_monitor_enabled false). Default posture = semantic off, monitor on.
 * ⚠ Post-compaction: reset ALL injection_log still_in_context = 0 for session
 * ⚠ Per-notification token budget ~500 tokens — NOT a fixed entry count
 * ⚠ 200ms performance budget — abort and log warning if exceeded
 */

import { Database } from 'bun:sqlite';
import type { ActivationResult, ActivationCandidate, SessionContext, EmbeddingProvider, Turn, ActivationMode } from '../types.js';
import { ENTRY_TYPES, isActiveEntryType } from '../types.js';
import {
  ACTIVATION_BUDGET_MS,
  ACTIVATION_NOTIFICATION_TOKEN_BUDGET,
  ACTIVATION_OBSERVATION_THRESHOLD,
  ACTIVATION_THRESHOLD,
  DEFAULT_ACTIVATION_MODE,
} from '../constants.js';
import { detectStimulus, detectStimulusFromTurns, checkCriticalEntries, resolveActivationMode } from './stimulus.js';
import { scoreActivation, applyGates } from './scoring.js';
import { samsDebug } from '../core/debug.js';
import { consumerReadTable } from '../embedding/space-readers.js';
import type { ScoredCandidate } from './scoring.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

/** CP-stm-108 (owner decision, option b): Mode 2 reads nomic only, from the active or retained family, until finalisation.
 * Once nomic's state family is purged, Mode 2 runs as it does without embeddings (trigger, keyword and subject; no novelty
 * gate) instead of embedding a nomic question each turn for vectors that are gone. Disabled Mode 2 reads nothing here. */
function modeTwoProvider(db: Database, provider: EmbeddingProvider | null | undefined,
  configured: ActivationMode): EmbeddingProvider | null | undefined {
  if (!provider || configured === 'disabled') return provider;
  try { return consumerReadTable(db, 'state', 'nomic') ? provider : null; } catch { return provider; }
}

// ─── Main Activation Check ──────────────────────────────────

/**
 * Check activation for the current message.
 *
 * CP-016: Now supports Turn-based detection and mode-based scoring.
 * When turns are provided, uses the new detectStimulusFromTurns path.
 * Falls back to legacy message-based detection for backward compatibility.
 *
 * @param db Database connection
 * @param message Current user message text
 * @param role Message author role ('user', 'assistant', 'system', etc.)
 * @param sessionState Current session context (mutated: last_critical_check_at updated)
 * @param recentMessages Previous user messages in this session (legacy sliding window)
 * @param turns Recent turns for turn-scoped detection (CP-016)
 * @param embeddingProvider Embedding provider for semantic detection
 * @param configuredMode Configured activation mode (default: hybrid)
 * @param vecAvailable Whether sqlite-vec extension is loaded (required for semantic queries)
 * @param notificationBudget Per-notification token budget (CP-050: from config.activation_notification_budget; constant fallback)
 * @param criticalMonitorEnabled CP-047 Rev 3: critical-entry monitor enable flag (from
 *        config.critical_monitor_enabled; default true). Orthogonal to configuredMode —
 *        when true, the structural mid-session foundational-change monitor runs even while
 *        semantic activation (configuredMode) is 'disabled'.
 * @returns ActivationResult if activation fires, null otherwise
 */
export async function checkActivation(
  db: Database,
  message: string,
  role: string,
  sessionState: SessionContext,
  recentMessages?: string[],
  turns?: Turn[],
  embeddingProvider?: EmbeddingProvider | null,
  configuredMode?: ActivationMode,
  vecAvailable?: boolean,
  notificationBudget?: number,
  criticalMonitorEnabled?: boolean,
): Promise<ActivationResult | null> {
  const startTime = performance.now();

  // ─── Guard: only user messages (§6.11.5) ──────────
  if (role !== 'user') return null;

  // ─── Guard: very short messages (§6.11.5) ─────────
  if (message.length < 10) return null;

  // Resolve activation mode (graceful degradation)
  embeddingProvider = modeTwoProvider(db, embeddingProvider, configuredMode ?? DEFAULT_ACTIVATION_MODE);
  const mode = resolveActivationMode(
    configuredMode ?? DEFAULT_ACTIVATION_MODE,
    embeddingProvider != null,
    vecAvailable ?? true,
  );

  // CP-047 Rev 3: the critical-entry monitor is ORTHOGONAL to semantic activation_mode.
  // Default ON (structural mid-session freshness); semantic Mode 2 is governed by `mode`.
  const monitorEnabled = criticalMonitorEnabled ?? true;

  // Truly off only when BOTH the semantic mode is 'disabled' AND the monitor is off
  // (the all-off quadrant). Otherwise the monitor (Step 1/3b) still runs.
  if (mode === 'disabled' && !monitorEnabled) return null;

  // ─── Step 1: Critical entry monitor (§6.11.0) ─────
  // Runs BEFORE standard activation (HM-06-003). CP-047 Rev 3: gated by
  // critical_monitor_enabled (default ON) — skipped only when the monitor is off.
  const criticalEntries = (monitorEnabled ? checkCriticalEntries(db, sessionState) : [])
    .filter(entry => isActiveEntryType(entry.type));

  // CP-047 Rev 3 (R3): advance last_critical_check_at ONLY when the monitor drained
  // (zero pending criticals). Holding the cursor while entries are pending lets the
  // still_in_context dedup re-surface a >LIMIT 5 / >token-budget overflow across
  // subsequent turns — no silent permanent drop. SQLite-compatible format (space
  // separator) matches state_entries.modified_at ('YYYY-MM-DD HH:MM:SS').
  if (criticalEntries.length === 0) {
    sessionState.last_critical_check_at = new Date().toISOString().replace('T', ' ').split('.')[0];
  }

  // Performance check
  if (performance.now() - startTime > ACTIVATION_BUDGET_MS) {
    samsDebug.warn('activation', `Activation check exceeded ${ACTIVATION_BUDGET_MS}ms budget, skipped`);
    return null;
  }

  // ─── Step 2: First message → critical only ────────
  if (!sessionState.session_injected) {
    if (criticalEntries.length === 0) return null;

    if (!validateActivationBatch(db, criticalEntries)) return null;
    if (!logActivations(db, criticalEntries, sessionState.session_id, 'critical_monitor')) return null;

    const notificationText = formatActivationNotification(
      criticalEntries, criticalEntries.length, 'critical_state_change',
      sessionState.message_count,
    );

    return {
      activated: true,
      entries: criticalEntries,
      notification_text: notificationText,
      tokens_used: estimateTokens(notificationText),
    };
  }

  // ─── Step 3a: Semantic activation (detect → score → gate) ──
  // CP-047 Rev 3: gated on semantic mode. When activation_mode is 'disabled' (default —
  // semantic Mode 2 hibernated), this entire block is skipped and `surviving` stays empty;
  // Step 3b below still assembles any critical-monitor entries (so mid-session foundational
  // changes surface even with semantic activation off).
  let surviving: ScoredCandidate[] = [];

  if (mode !== 'disabled') {
    const detected = await detectSemanticSurvivors(
      db, message, sessionState, recentMessages, turns, embeddingProvider, mode, vecAvailable, startTime,
    );
    if (detected === null) return null;
    surviving = detected;
  }

  // ─── Step 3b: Assembly (ALWAYS runs) ──────────────
  // CP-047 Rev 3: merge critical-monitor entries with any surviving semantic candidates.
  // NOT gated on mode — mid-session foundational changes must surface via the critical
  // monitor even when semantic Mode 2 is disabled. With surviving=[] (semantic off / no
  // hits), this assembles critical-only; the length check handles "nothing changed".
  const allCandidates: ActivationCandidate[] = [
    ...criticalEntries,
    ...surviving.map(toActivationCandidate),
  ].filter(candidate => isActiveEntryType(candidate.type));

  if (allCandidates.length === 0) return null;

  // Performance check
  if (performance.now() - startTime > ACTIVATION_BUDGET_MS) {
    samsDebug.warn('activation', `Activation check exceeded ${ACTIVATION_BUDGET_MS}ms budget, skipped`);
    return null;
  }

  // ─── Step 4: Fill notification within token budget ─
  allCandidates.sort((a, b) => b.effective_activation - a.effective_activation);

  const { included, totalQualifying } = fillTokenBudget(
    allCandidates, surviving, notificationBudget ?? ACTIVATION_NOTIFICATION_TOKEN_BUDGET,
  );

  if (included.length === 0) return null;

  // Re-resolve the complete batch before topic derivation, rendering, counters, or logging.
  if (!validateActivationBatch(db, included)) return null;

  // Derive topic from highest-scoring entry.
  // CP-047 Rev 3 (D-R3): a monitor-only notice (no surviving semantic candidates) is a
  // structural state-change alert, not topic-relevance — frame it as 'critical_state_change',
  // matching the first-message critical path (Step 2).
  const topicMessages = recentMessages ? [...recentMessages, message] : [message];
  const topic = (surviving.length === 0 && criticalEntries.length > 0)
    ? 'critical_state_change'
    : deriveTopic(included[0], topicMessages);

  const notificationText = formatActivationNotification(
    included, totalQualifying, topic,
    sessionState.message_count,
  );

  // ─── Step 5: Log to injection_log ─────────────────
  const includedCritical = included.filter(e =>
    criticalEntries.some(c => c.entry_id === e.entry_id),
  );
  const includedStandard = included.filter(e =>
    !criticalEntries.some(c => c.entry_id === e.entry_id),
  );
  if (includedCritical.length > 0) {
    if (!logActivations(db, includedCritical, sessionState.session_id, 'critical_monitor')) return null;
  }
  if (includedStandard.length > 0) {
    if (!logActivations(db, includedStandard, sessionState.session_id, 'activation')) return null;
  }

  // ─── Step 6: Track activation count ───────────────
  sessionState.entries_accessed += included.length;
  const activationCount = countSessionActivations(db, sessionState.session_id);
  if (activationCount > ACTIVATION_OBSERVATION_THRESHOLD) {
    samsDebug.warn('activation', 'High activation rate — consider threshold calibration or trigger review', {
      activationCount,
      sessionId: sessionState.session_id,
    });
  }

  return {
    activated: true,
    entries: included,
    notification_text: notificationText,
    tokens_used: estimateTokens(notificationText),
  };
}

// ─── Semantic detection (Step 3a) ───────────────────────────

/**
 * Step 3a — detect → score → gate, for a resolved non-disabled mode. Shared by checkActivation
 * and the CP-stm-078 notice-host monitor. Returns the surviving candidates, or null when the
 * performance budget (measured from `startTime`) was exceeded.
 */
async function detectSemanticSurvivors(
  db: Database,
  message: string,
  sessionState: SessionContext,
  recentMessages: string[] | undefined,
  turns: Turn[] | undefined,
  embeddingProvider: EmbeddingProvider | null | undefined,
  mode: Exclude<ActivationMode, 'disabled'>,
  vecAvailable: boolean | undefined,
  startTime: number,
): Promise<ScoredCandidate[] | null> {
  let stimulusCandidates;

  if (turns && turns.length > 0) {
    // CP-016: Turn-based detection with dual paths
    stimulusCandidates = await detectStimulusFromTurns(
      db, turns, sessionState, embeddingProvider ?? null, mode,
    );
  } else {
    // Legacy: message-based detection
    const allMessages = recentMessages ? [...recentMessages, message] : [message];
    stimulusCandidates = detectStimulus(db, allMessages, sessionState);
  }

  // Defense in depth: candidate type is untrusted until narrowed, even when source SQL filters it.
  stimulusCandidates = stimulusCandidates.filter(candidate => isActiveEntryType(candidate.type));

  // Performance check
  if (performance.now() - startTime > ACTIVATION_BUDGET_MS) {
    samsDebug.warn('activation', `Activation check exceeded ${ACTIVATION_BUDGET_MS}ms budget, skipped`);
    return null;
  }

  // Score candidates (mode-aware)
  const scored: ScoredCandidate[] = stimulusCandidates.map(c =>
    scoreActivation(c, sessionState, mode),
  );

  // CP-035: Score diagnostic logging — top candidates before and after gating
  if (scored.length > 0) {
    const sortedByScore = [...scored].sort((a, b) => b.effective_activation - a.effective_activation);
    const top5 = sortedByScore.slice(0, 5);
    samsDebug.debug('activation', 'Score distribution (top 5 pre-gate)', {
      scores: top5.map(c => ({
        id: c.entry_id,
        title: c.title?.slice(0, 50),
        effective: +c.effective_activation.toFixed(4),
        raw: +c.activation_score.toFixed(4),
        kw: +c.keyword_score.toFixed(4),
        subj: +c.subject_bonus.toFixed(2),
        trigger: +c.trigger_match.toFixed(1),
        sources: c.match_sources.join('+'),
      })),
      threshold: ACTIVATION_THRESHOLD,
      aboveThreshold: scored.filter(c => c.effective_activation >= ACTIVATION_THRESHOLD).length,
      totalScored: scored.length,
    });
  }

  // Apply gates (awareness already in SQL, novelty + threshold gates here)
  const surviving = applyGates(db, scored, sessionState, embeddingProvider, vecAvailable)
    .filter(candidate => isActiveEntryType(candidate.type));

  // CP-035: Log surviving candidates after all gates
  if (surviving.length > 0) {
    samsDebug.debug('activation', 'Candidates surviving all gates', {
      count: surviving.length,
      entries: surviving.map(c => ({
        id: c.entry_id,
        title: c.title?.slice(0, 50),
        effective: +c.effective_activation.toFixed(4),
      })),
    });
  }
  return surviving;
}

/**
 * CP-stm-078 §4.4: opt-in semantic candidates for a notice host's single notice, under today's
 * scoring and gates; nothing is logged here (the caller acknowledges what it delivers). Empty when
 * semantic activation is disabled or the latest user text is under ten characters, as today.
 */
export async function collectSemanticCandidates(
  db: Database,
  message: string,
  sessionState: SessionContext,
  recentMessages: string[] | undefined,
  turns: Turn[] | undefined,
  embeddingProvider: EmbeddingProvider | null | undefined,
  configuredMode: ActivationMode | undefined,
  vecAvailable: boolean | undefined,
): Promise<ActivationCandidate[]> {
  if (message.length < 10) return [];
  embeddingProvider = modeTwoProvider(db, embeddingProvider, configuredMode ?? DEFAULT_ACTIVATION_MODE);
  const mode = resolveActivationMode(
    configuredMode ?? DEFAULT_ACTIVATION_MODE,
    embeddingProvider != null,
    vecAvailable ?? true,
  );
  if (mode === 'disabled') return [];
  const survivors = await detectSemanticSurvivors(
    db, message, sessionState, recentMessages, turns, embeddingProvider, mode, vecAvailable, performance.now(),
  );
  return (survivors ?? [])
    .sort((a, b) => b.effective_activation - a.effective_activation)
    .map(toActivationCandidate);
}

// ─── Compaction Reset ───────────────────────────────────────

/**
 * Reset all injection_log entries for a session after compaction (§6.11.3).
 *
 * Sets still_in_context = 0 for ALL entries in the session.
 * Called after context compaction to reset awareness gate.
 * Mode 1 re-injection then re-populates still_in_context for entries
 * that are actually re-injected.
 *
 * Returns the number of rows affected (CP-031.08).
 */
export function resetInjectionLogForCompaction(db: Database, sessionId: string): number {
  const result = db.prepare(
    `UPDATE injection_log SET still_in_context = 0 WHERE session_id = ?`,
  ).run(sessionId);
  return result.changes;
}

// ─── Notification Formatting ────────────────────────────────

/**
 * Format activation notification as XML (§6.11.4).
 *
 * Format:
 * ```xml
 * <sams:activation topic="[topic]" entries="[count]" of_total="[total]" turn="[turn]">
 * SAMS: [count] of [total] entries relevant to your current topic. Retrieve with sams_get_state(id) or sams_search('[topic]').
 *   - [entry_id]: [title] ([type], confidence: [conf])
 *     Preview: "[first ~50 chars]..."
 * </sams:activation>
 * ```
 */
export function formatActivationNotification(
  entries: ActivationCandidate[],
  totalQualifying: number,
  topic: string,
  turn?: number,
): string {
  const lines: string[] = [];

  const turnAttr = turn != null ? ` turn="${turn}"` : '';
  lines.push(
    `<sams:activation topic="${escapeXml(topic)}" entries="${entries.length}" of_total="${totalQualifying}"${turnAttr}>`,
  );
  lines.push(
    `SAMS: ${entries.length} of ${totalQualifying} entries relevant to your current topic. ` +
    `Retrieve with sams_get_state(id) or sams_search('${escapeXml(topic)}').`,
  );

  for (const entry of entries) {
    // FIX-V6: Display entry's epistemic confidence, not activation_score
    const conf = entry.confidence.toFixed(2);
    // FIX-V7: XML-escape all text content in notification
    const title = escapeXml(entry.title || '(untitled)');
    const entryType = escapeXml(entry.type || 'unknown');
    const entryId = escapeXml(entry.entry_id);
    lines.push(`  - ${entryId}: ${title} (${entryType}, confidence: ${conf})`);

    // Preview line: compact_summary preferred, else first ~50 chars of content
    const previewSource = entry.compact_summary || entry.content;
    if (previewSource) {
      const preview = previewSource.length > 50
        ? previewSource.slice(0, 50) + '...'
        : previewSource;
      lines.push(`    Preview: "${escapeXml(preview)}"`);
    }
  }

  lines.push('</sams:activation>');

  return lines.join('\n');
}

// ─── Internal Helpers ───────────────────────────────────────

/** Convert ScoredCandidate to ActivationCandidate */
function toActivationCandidate(scored: ScoredCandidate): ActivationCandidate {
  return {
    entry_id: scored.entry_id,
    title: scored.title,
    type: scored.type,
    content: scored.content,
    compact_summary: scored.compact_summary,
    confidence: scored.confidence,
    activation_score: scored.activation_score,
    effective_activation: scored.effective_activation,
    match_sources: scored.match_sources,
  };
}

/**
 * Fill notification entries within token budget (~500 tokens).
 * Add entries in descending effective_activation order until budget exhausted.
 */
function fillTokenBudget(
  candidates: ActivationCandidate[],
  scoredCandidates: ScoredCandidate[],
  tokenBudget: number,
): { included: ActivationCandidate[]; totalQualifying: number } {
  const totalQualifying = candidates.length;
  const included: ActivationCandidate[] = [];
  let tokensUsed = 0;

  // Estimate overhead for XML wrapper
  const overheadTokens = 30; // ~120 chars for wrapper
  tokensUsed += overheadTokens;

  for (const candidate of candidates) {
    // Estimate tokens for this entry line + preview line
    // FIX-V6: Use entry confidence for display, matching formatActivationNotification
    const entryType = candidate.type || 'unknown';
    const entryText = `  - ${candidate.entry_id}: ${candidate.title || '(untitled)'} (${entryType}, confidence: ${candidate.confidence.toFixed(2)})`;
    let entryTokens = estimateTokens(entryText);

    // Account for preview line
    const previewSource = candidate.compact_summary || candidate.content;
    if (previewSource) {
      const preview = previewSource.length > 50 ? previewSource.slice(0, 50) + '...' : previewSource;
      entryTokens += estimateTokens(`    Preview: "${preview}"`);
    }

    if (tokensUsed + entryTokens > tokenBudget && included.length > 0) {
      break; // Budget would be exceeded, stop (always include at least one)
    }

    included.push(candidate);
    tokensUsed += entryTokens;
  }

  return { included, totalQualifying };
}

/** Derive a topic string from the highest-scoring entry */
function deriveTopic(entry: ActivationCandidate, messages: string[]): string {
  // Use section path if available, else first few words of title
  if (entry.title) {
    return entry.title.length > 40 ? entry.title.slice(0, 40) + '...' : entry.title;
  }
  // Fallback: first significant term from latest message
  const lastMsg = messages[messages.length - 1] || '';
  const words = lastMsg.split(/\s+/).filter(w => w.length > 3).slice(0, 3);
  return words.join(' ') || 'relevant_state';
}

/**
 * Log activation entries to injection_log.
 *
 * §6.11.4: Record each notified entry with injection_type and still_in_context = 1.
 * Do NOT update retrieval_strength or storage_strength — no content was retrieved.
 */
function logActivations(
  db: Database,
  entries: ActivationCandidate[],
  sessionId: string,
  injectionType: 'activation' | 'critical_monitor',
): boolean {
  if (!validateActivationBatch(db, entries)) return false;

  const resolved = new Map<string, number>();
  const lookup = db.prepare<{ id: number; type: string }, [string]>(
    'SELECT id, type FROM state_entries WHERE entry_id = ?'
  );
  for (const entry of entries) {
    const row = lookup.get(entry.entry_id);
    if (!row || !isActiveEntryType(row.type)) return false;
    resolved.set(entry.entry_id, row.id);
  }

  const stmt = db.prepare(`
    INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type, still_in_context)
    SELECT ?, se.id, COALESCE(se.content_hash, ''), ?, 1
    FROM state_entries se
    WHERE se.id = ? AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})
  `);

  try {
    db.transaction(() => {
      for (const entry of entries) {
        const result = stmt.run(sessionId, injectionType, resolved.get(entry.entry_id)!);
        if (result.changes !== 1) {
          throw new Error(`Activation entry became inactive before logging: ${entry.entry_id}`);
        }
      }
    })();
    return true;
  } catch (err) {
    samsDebug.warn('activation', 'logActivations batch insert failed', {
      error: err instanceof Error ? err.message : String(err),
      injectionType,
      entryCount: entries.length,
    });
    return false;
  }
}

/** Validate a direct activation batch against both candidate and current database types. */
function validateActivationBatch(db: Database, entries: ActivationCandidate[]): boolean {
  const lookup = db.prepare<{ type: string }, [string]>(
    'SELECT type FROM state_entries WHERE entry_id = ?'
  );
  for (const entry of entries) {
    if (!isActiveEntryType(entry.type)) return false;
    const row = lookup.get(entry.entry_id);
    if (!row || !isActiveEntryType(row.type)) return false;
  }
  return true;
}

/** Count total activation entries logged for this session */
function countSessionActivations(db: Database, sessionId: string): number {
  const row = db.prepare(
    `SELECT COUNT(*) as cnt FROM injection_log
     JOIN state_entries se ON se.id = injection_log.state_entry_id
     WHERE session_id = ?
       AND injection_type IN ('activation', 'critical_monitor')
       AND se.type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`,
  ).get(sessionId) as { cnt: number } | null;
  return row?.cnt ?? 0;
}

/** Rough token estimation: ~4 chars per token */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Escape XML special characters */
function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
