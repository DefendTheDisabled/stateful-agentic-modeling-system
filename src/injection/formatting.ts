/**
 * Module 5 — Injection Formatting (§6.5.1)
 * Convert injection payload JSON to structured markdown for context injection.
 *
 * This is a PRESENTATION LAYER — zero LLM calls, deterministic template rendering.
 * The formatting layer sits between SAMS Core JSON and anti-feedback wrapping.
 *
 * ⚠ Group by type, order by relevance_score DESC within groups
 * ⚠ Show confidence only when it differs from default 0.8 or non-asserted/verified
 * ⚠ Render the pipeline-selected content; formatting applies no second truncation
 * ⚠ Empty sections are omitted
 */

import type {
  InjectionState,
  InjectionEntry,
  DeltaSummary,
  DeltaDetail,
  AvailableStateEntry,
  CrossProjectNotification,
} from '../types.js';
import { isActiveEntryType } from '../types.js';

const CONTENT_TRUNCATION_TOKENS = 500;
const CONTENT_TRUNCATION_CHARS = 500; // ~500 chars ≈ 125 tokens
const DEFAULT_CONFIDENCE = 0.8;

/**
 * Convert a UUID-prefixed entry_id to a human-readable display form.
 * After CP-028 UUID migration, entry_ids are stored as `{uuid}:{seq}`.
 * For display, replace the UUID prefix with the project name: `{project_name}:{seq}`.
 */
export function displayEntryId(entryId: string, projectName: string): string {
  if (!projectName) return entryId;
  const uuidPrefix = entryId.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i);
  if (uuidPrefix) {
    return `${projectName}:${entryId.substring(uuidPrefix[0].length)}`;
  }
  return entryId;
}

/**
 * Format the injection payload as structured markdown (§6.5.1).
 *
 * Renders InjectionState into the template format defined in the spec.
 * Returns markdown without the <sams:state> envelope; the SAMS plugin message layer (MessageHandler.formatInjectionPayload) wraps it.
 */
export function formatInjection(state: InjectionState): string {
  const sections: string[] = [];
  const projectName = state.metadata.project_name ?? '';
  const date = new Date().toISOString().split('T')[0];

  // Narrow untrusted presentation input before grouping, counting, or rendering.
  const allEntries = [...state.tier_1_content, ...state.tier_2_content]
    .filter(entry => isActiveEntryType(entry.type));
  const totalEntries = allEntries.length;

  // Header
  sections.push(`## Project State (SAMS Injection — ${totalEntries} entries, ${date})`);

  // ── Project Identity ──────────────────────────────────────
  const projectState = allEntries.filter(e => e.type === 'project_state');
  if (projectState.length > 0) {
    sections.push('\n### Project Identity');
    for (const entry of sortByRelevance(projectState)) {
      sections.push(formatProjectStateEntry(entry));
    }
  }

  // ── Active Constraints ────────────────────────────────────
  const constraints = allEntries.filter(e => e.type === 'constraint');
  if (constraints.length > 0) {
    sections.push('\n### Active Constraints');
    for (const entry of sortByRelevance(constraints)) {
      sections.push(formatBulletEntry(entry, true));
    }
  }

  // ── Working Model ─────────────────────────────────────────
  const workingModel = allEntries.filter(e => e.type === 'working_model');
  if (workingModel.length > 0) {
    sections.push('\n### Working Model');
    for (const entry of sortByRelevance(workingModel)) {
      sections.push(formatWorkingModelEntry(entry));
    }
  }

  // ── Key Decisions ─────────────────────────────────────────
  const decisions = allEntries.filter(e => e.type === 'decision');
  if (decisions.length > 0) {
    sections.push('\n### Key Decisions');
    for (const entry of sortByRelevance(decisions)) {
      sections.push(formatBulletEntry(entry, true));
    }
  }

  // ── Recent Observations ───────────────────────────────────
  const observations = allEntries.filter(e => e.type === 'observation');
  if (observations.length > 0) {
    sections.push('\n### Recent Observations');
    for (const entry of sortByRelevance(observations)) {
      sections.push(formatObservationEntry(entry));
    }
  }

  // ── Agent State ───────────────────────────────────────────
  const agentState = allEntries.filter(e => e.type === 'agent_state');
  if (agentState.length > 0) {
    sections.push('\n### Agent State');
    for (const entry of sortByRelevance(agentState)) {
      sections.push(formatAgentStateEntry(entry, projectName));
    }
  }

  // ── Other types (todo, guide) ─────────────────────────────
  const todos = allEntries.filter(e => e.type === 'todo');
  if (todos.length > 0) {
    sections.push('\n### Tasks');
    for (const entry of sortByRelevance(todos)) {
      sections.push(formatBulletEntry(entry, true));
    }
  }

  const guides = allEntries.filter(e => e.type === 'guide');
  if (guides.length > 0) {
    sections.push('\n### Guides');
    for (const entry of sortByRelevance(guides)) {
      sections.push(formatBulletEntry(entry, true));
    }
  }

  // ── Changes Since Last Session ────────────────────────────
  const activeDeltaDetails = state.delta_summary?.details
    .filter(detail => isActiveEntryType(detail.type)) ?? [];
  if (state.delta_summary && activeDeltaDetails.length > 0) {
    sections.push('\n### Changes Since Last Session');
    sections.push(formatDeltaSummary({ ...state.delta_summary, details: activeDeltaDetails }, projectName));
  }

  // ── Available State Index ─────────────────────────────────
  if (state.available_state_index.length > 0) {
    sections.push('\n### Available State Index');
    sections.push(formatAvailableIndex(state.available_state_index, projectName));
  }

  // ── Notifications ─────────────────────────────────────────
  if (state.notifications.length > 0) {
    sections.push('\n### Notifications');
    for (const notif of state.notifications) {
      sections.push(formatNotification(notif));
    }
  }

  // ── Footer ────────────────────────────────────────────────
  sections.push('\n---');
  sections.push(
    `*SAMS injection complete. ${state.metadata.tokens_used}/${state.metadata.tokens_used + state.metadata.tokens_remaining} tokens. ` +
    `${state.metadata.entries_available} additional entries available via search.*`
  );

  return sections.join('\n');
}

// ─── Entry Formatting Helpers ──────────────────────────────────

function sortByRelevance(entries: InjectionEntry[]): InjectionEntry[] {
  return [...entries].sort((a, b) => {
    const scoreA = a.relevance_score ?? 0;
    const scoreB = b.relevance_score ?? 0;
    return scoreB - scoreA;
  });
}

function truncateContent(content: string, estimatedTokens?: number): string {
  // If under threshold, return as-is
  if (!estimatedTokens || estimatedTokens <= CONTENT_TRUNCATION_TOKENS) {
    return content;
  }
  // Truncate to ~500 chars
  if (content.length <= CONTENT_TRUNCATION_CHARS) {
    return content;
  }
  return content.slice(0, CONTENT_TRUNCATION_CHARS) + '... [use sams_get_state for full content]';
}

function shouldShowConfidence(entry: InjectionEntry): boolean {
  // Show confidence when it differs from default or non-standard status
  if (entry.confidence !== DEFAULT_CONFIDENCE) return true;
  const status = (entry as any).epistemic_status;
  if (status && status !== 'asserted' && status !== 'verified') return true;
  return false;
}

function confidenceStr(entry: InjectionEntry): string {
  if (!shouldShowConfidence(entry)) return '';
  return ` (confidence: ${entry.confidence.toFixed(2)})`;
}

function formatProjectStateEntry(entry: InjectionEntry): string {
  const content = truncateContent(entry.content);
  return `- **${entry.title ?? 'Project State'}**: ${content}${confidenceStr(entry)}`;
}

function formatBulletEntry(entry: InjectionEntry, showTitle: boolean): string {
  const content = truncateContent(entry.content);
  if (showTitle && entry.title) {
    return `- **${entry.title}**: ${content}${confidenceStr(entry)}`;
  }
  return `- ${content}${confidenceStr(entry)}`;
}

function formatWorkingModelEntry(entry: InjectionEntry): string {
  const content = truncateContent(entry.content);
  const status = (entry as any).epistemic_status ?? '';
  const statusStr = status && status !== 'asserted' && status !== 'verified'
    ? ` (${status})`
    : '';
  return `- **${entry.title ?? 'Working Model'}**: ${content}${statusStr}${confidenceStr(entry)}`;
}

function formatObservationEntry(entry: InjectionEntry): string {
  const content = truncateContent(entry.content);
  const status = (entry as any).epistemic_status ?? '';
  const statusStr = status && status !== 'asserted' && status !== 'verified'
    ? ` (${status})`
    : '';
  return `- ${content}${statusStr}`;
}

function formatAgentStateEntry(entry: InjectionEntry, projectName: string): string {
  const content = truncateContent(entry.content);
  // Use entry_id as the agent identifier if no title
  return `- **${entry.title ?? displayEntryId(entry.entry_id, projectName)}**: ${content}`;
}

// ─── Delta Summary ─────────────────────────────────────────────

function formatDeltaSummary(delta: DeltaSummary, projectName: string): string {
  const lines: string[] = [];
  for (const detail of delta.details.filter(detail => isActiveEntryType(detail.type))) {
    lines.push(formatDeltaDetail(detail, projectName));
  }
  return lines.join('\n');
}

function formatDeltaDetail(detail: DeltaDetail, projectName: string): string {
  const displayId = displayEntryId(detail.entry_id, projectName);
  switch (detail.change_type) {
    case 'NEW':
      return `- NEW: ${displayId} ${detail.title ?? ''} (${detail.type})`;
    case 'UPDATED':
      const fields = detail.fields_changed?.join(', ') ?? 'content';
      return `- UPDATED: ${displayId} ${detail.title ?? ''} — fields changed: ${fields}`;
    case 'SUPERSEDED':
      const supersededBy = detail.superseded_by ? displayEntryId(detail.superseded_by, projectName) : 'unknown';
      return `- SUPERSEDED: ${displayId} ${detail.title ?? ''} → replaced by ${supersededBy}`;
  }
}

// ─── Available Index ───────────────────────────────────────────

function formatAvailableIndex(entries: AvailableStateEntry[], projectName: string): string {
  const lines = entries.map(e => {
    const displayId = displayEntryId(e.entry_id, projectName);
    const title = e.title ?? e.section ?? 'untitled';
    if (e.compact_summary_source === 'content_passthrough') {
      // Tier 1: Full content inline — no retrieval needed
      return `- ${displayId}: ${e.compact_summary}`;
    } else if (e.compact_summary && e.compact_summary_source === 'agent_generated') {
      // Tier 2: Agent summary — retrieval available for full content
      return `- ${displayId}: ${title} — ${e.compact_summary} (~${e.estimated_tokens ?? '?'} tokens)`;
    }
    // Tier 3: Title-only — retrieval needed
    return `- ${displayId}: ${title} (~${e.estimated_tokens ?? '?'} tokens, ${e.staleness_days}d ago)`;
  });
  lines.push('Use `sams_search` or `sams_get_state` to retrieve.');
  return lines.join('\n');
}

// ─── Notifications ─────────────────────────────────────────────

function formatNotification(notif: CrossProjectNotification): string {
  return `- **[${notif.from_project}]** (${notif.type}): ${notif.content}`;
}
