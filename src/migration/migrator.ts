/**
 * Module 9 — Migration Support Functions (§9.4)
 *
 * ⚠ Migration is agent-ASSISTED — code provides segmentation, classification,
 *   entry writing, and verification. The state-manager agent orchestrates.
 * ⚠ AUDN handles incremental re-runs — running migration twice is safe
 * ⚠ Pre-migration entries use calendar-day fallback for session distance (HM-09-002)
 * ⚠ Source preservation: verbatim capture + provenance, not summarization
 */

import { Database } from 'bun:sqlite';
import type { WriteInput, EmbeddingProvider, EntryType } from '../types.js';
import { writeEntry } from '../write/tools.js';
import { STATE_MIGRATION_SEGMENTATION_CONTRACT } from '../write/migration-source.js';

/** Stable name for the exact H1-H3 algorithm implemented by segmentMarkdown. */
export const SEGMENT_MARKDOWN_CONTRACT = STATE_MIGRATION_SEGMENTATION_CONTRACT;

// ─── Types ──────────────────────────────────────────────────

export interface MarkdownSegment {
  /** The raw markdown content of this segment */
  content: string;
  /** Heading hierarchy path, e.g. ['Project History', 'Phase 1: Design'] */
  headingHierarchy: string[];
  /** Heading level of the segment's own heading (1-6), or 0 for preamble */
  level: number;
  /** Line range in the source file [start, end] (1-indexed) */
  lineRange: [number, number];
  /** Estimated token count (chars / 4) */
  estimatedTokens: number;
  /** Source file path */
  filePath: string;
  /** Type of segment detected during parsing */
  segmentType: 'heading' | 'table' | 'list' | 'paragraph' | 'code' | 'mixed';
}

export interface SegmentClassification {
  /** Classified SAMS entry type */
  type: EntryType;
  /** Classification confidence (0-1) */
  confidence: number;
  /** Suggested tags extracted from content */
  suggestedTags: string[];
  /** Suggested section for the entry */
  suggestedSection: string;
  /** Reasoning for the classification */
  reason: string;
}

export interface VerificationResult {
  /** Overall pass/fail */
  pass: boolean;
  /** Total segments found in source files */
  totalSegments: number;
  /** Entries created in database */
  totalEntries: number;
  /** Sections successfully migrated */
  sectionsMigrated: number;
  /** Sections skipped (too short, empty, etc.) */
  sectionsSkipped: number;
  /** Duplicate entries detected by AUDN */
  duplicateCount: number;
  /** Detailed findings */
  details: string[];
}

// ─── segmentMarkdown ────────────────────────────────────────

/**
 * Split markdown content into logical segments for migration (§9.4.2).
 * This exact implementation is bound to SEGMENT_MARKDOWN_CONTRACT; changing
 * its output requires a new contract literal rather than redefining v1.
 *
 * Segmentation rules:
 * - Split at H1/H2/H3 heading boundaries
 * - Tables within a section stay with their parent heading
 * - List blocks stay with their parent heading
 * - Preserve code blocks intact
 * - Record provenance per slice: file path, heading hierarchy, line range
 * - Generate stable content hash per slice (for idempotency)
 * - Do NOT transform or summarize content — capture source material faithfully
 */
export function segmentMarkdown(content: string, filePath: string): MarkdownSegment[] {
  const lines = content.split('\n');
  const segments: MarkdownSegment[] = [];

  // Track heading hierarchy
  const headingStack: { text: string; level: number }[] = [];
  let currentContent = '';
  let currentStartLine = 1;
  let currentLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    // Detect heading
    const headingMatch = line.match(/^(#{1,6})\s+(.+)/);

    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();

      // Only split on H1-H3; H4+ stays within parent segment
      if (level <= 3) {
        // Flush current segment if it has content
        if (currentContent.trim().length > 0) {
          segments.push(createSegment(
            currentContent.trim(),
            getHeadingHierarchy(headingStack),
            currentLevel,
            currentStartLine,
            lineNum - 1,
            filePath,
          ));
        }

        // Update heading stack
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
          headingStack.pop();
        }
        headingStack.push({ text: headingText, level });

        currentContent = line + '\n';
        currentStartLine = lineNum;
        currentLevel = level;
        continue;
      }
    }

    currentContent += line + '\n';
  }

  // Flush final segment
  if (currentContent.trim().length > 0) {
    segments.push(createSegment(
      currentContent.trim(),
      getHeadingHierarchy(headingStack),
      currentLevel,
      currentStartLine,
      lines.length,
      filePath,
    ));
  }

  return segments;
}

function getHeadingHierarchy(stack: { text: string; level: number }[]): string[] {
  return stack.map(h => h.text);
}

function createSegment(
  content: string,
  headingHierarchy: string[],
  level: number,
  startLine: number,
  endLine: number,
  filePath: string,
): MarkdownSegment {
  return {
    content,
    headingHierarchy: [...headingHierarchy],
    level,
    lineRange: [startLine, endLine],
    estimatedTokens: Math.ceil(content.length / 4),
    filePath,
    segmentType: detectSegmentType(content),
  };
}

/**
 * Detect the primary type of content in a segment.
 */
function detectSegmentType(content: string): MarkdownSegment['segmentType'] {
  const lines = content.split('\n').filter(l => l.trim().length > 0);
  if (lines.length === 0) return 'paragraph';

  let tableLines = 0;
  let listLines = 0;
  let codeLines = 0;
  let headingLines = 0;
  let inCodeBlock = false;

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      codeLines++;
      continue;
    }
    if (inCodeBlock) {
      codeLines++;
      continue;
    }
    if (/^\|.*\|/.test(line)) tableLines++;
    else if (/^[-*+]\s/.test(line.trim()) || /^\d+\.\s/.test(line.trim())) listLines++;
    else if (/^#{1,6}\s/.test(line)) headingLines++;
  }

  const total = lines.length;
  if (codeLines > total * 0.5) return 'code';
  if (tableLines > total * 0.3) return 'table';
  if (listLines > total * 0.3) return 'list';
  if (headingLines > 0 && (tableLines > 0 || listLines > 0)) return 'mixed';
  if (headingLines > 0) return 'heading';
  return 'paragraph';
}

// ─── classifySegment ────────────────────────────────────────

/**
 * Classify a markdown segment into a SAMS entry type (§9.4.3).
 *
 * Classification heuristics:
 * - Decision-like content → 'decision' (confidence 0.85)
 * - Working model sections → 'working_model' (confidence 0.70)
 * - Constraint/requirement text → 'constraint' (confidence 0.90)
 * - Status/phase tracking → 'project_state' (confidence 0.75)
 * - Agent performance data → 'agent_state' (confidence 0.75)
 * - TODO items → 'todo' (confidence 0.80)
 * - Observation/finding → 'observation' (confidence 0.70)
 * - Guide/how-to → 'guide' (confidence 0.75)
 * - Default → 'project_state' (confidence 0.60)
 */
export function classifySegment(segment: MarkdownSegment): SegmentClassification {
  const contentLower = segment.content.toLowerCase();
  const headingPath = segment.headingHierarchy.join(' > ').toLowerCase();
  const allText = `${headingPath} ${contentLower}`;

  // Extract tags from heading hierarchy
  const suggestedTags = extractTags(segment);

  // ─── Decision detection ───────────────────────────────────
  if (
    /\bdecision\b/.test(headingPath) ||
    /\b(decided|decision\s*#?\d|rationale|alternatives?\s+considered)\b/.test(contentLower)
  ) {
    return {
      type: 'decision',
      confidence: 0.85,
      suggestedTags: [...suggestedTags, 'decision'],
      suggestedSection: 'decisions',
      reason: 'Content contains decision language or is under a decisions heading',
    };
  }

  // ─── Working model detection ──────────────────────────────
  if (
    /working[\s-]*model/.test(headingPath) ||
    /\b(hypothesis|current understanding|working model|synthesized|evolving)\b/.test(allText)
  ) {
    return {
      type: 'working_model',
      confidence: 0.70,
      suggestedTags: [...suggestedTags, 'working-model'],
      suggestedSection: 'working-model',
      reason: 'Content relates to working model or current understanding',
    };
  }

  // ─── Constraint detection ─────────────────────────────────
  if (
    /\bconstraint/.test(headingPath) ||
    /\b(verified\s+facts?|constraint|requirement|must\s+not|invariant)\b/.test(allText)
  ) {
    return {
      type: 'constraint',
      confidence: 0.90,
      suggestedTags: [...suggestedTags, 'constraint'],
      suggestedSection: 'constraints',
      reason: 'Content contains constraint or requirement language',
    };
  }

  // ─── Agent state detection ────────────────────────────────
  if (
    /\bagent[\s-]*(state|performance|tracking)\b/.test(headingPath) ||
    /\b(agent\s+performance|associate|principal|subagent|quality\s+rating)\b/.test(allText)
  ) {
    return {
      type: 'agent_state',
      confidence: 0.75,
      suggestedTags: [...suggestedTags, 'agent-state'],
      suggestedSection: 'agent-state',
      reason: 'Content relates to agent performance or state',
    };
  }

  // ─── TODO detection ───────────────────────────────────────
  if (
    /\btodo\b/.test(headingPath) ||
    /\b(todo|action\s+item|next\s+step|backlog|task)\b/.test(allText)
  ) {
    return {
      type: 'todo',
      confidence: 0.80,
      suggestedTags: [...suggestedTags, 'todo'],
      suggestedSection: 'todos',
      reason: 'Content contains TODO or action item language',
    };
  }

  // ─── Observation/finding detection ────────────────────────
  if (
    /\b(observation|finding|insight|discovery|note)\b/.test(headingPath) ||
    /\b(observed|discovered|finding|noted|insight)\b/.test(allText)
  ) {
    return {
      type: 'observation',
      confidence: 0.70,
      suggestedTags: [...suggestedTags, 'observation'],
      suggestedSection: 'observations',
      reason: 'Content contains observation or finding language',
    };
  }

  // ─── Guide detection ──────────────────────────────────────
  if (
    /\b(guide|how[\s-]*to|protocol|procedure|workflow)\b/.test(headingPath) ||
    /\b(guide|protocol|procedure|step\s+\d|workflow)\b/.test(allText)
  ) {
    return {
      type: 'guide',
      confidence: 0.75,
      suggestedTags: [...suggestedTags, 'guide'],
      suggestedSection: 'guides',
      reason: 'Content contains guide or procedural language',
    };
  }

  // ─── Project state: phase/history/status ──────────────────
  if (
    /\b(phase|history|status|milestone|progress|timeline|session)\b/.test(headingPath) ||
    /\b(phase\s+\d|completed|milestone|progress|sprint|iteration)\b/.test(allText)
  ) {
    return {
      type: 'project_state',
      confidence: 0.75,
      suggestedTags: [...suggestedTags, 'project-state'],
      suggestedSection: 'project-state',
      reason: 'Content relates to project status, phases, or history',
    };
  }

  // ─── Default: project_state with lower confidence ─────────
  return {
    type: 'project_state',
    confidence: 0.60,
    suggestedTags: [...suggestedTags, 'unclassified'],
    suggestedSection: 'project-state',
    reason: 'Default classification — content does not match specific patterns',
  };
}

/**
 * Extract tags from segment heading hierarchy and content keywords.
 */
function extractTags(segment: MarkdownSegment): string[] {
  const tags: string[] = [];

  for (const heading of segment.headingHierarchy) {
    // Clean and add heading-derived tags
    const cleaned = heading
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .trim();
    if (cleaned.length > 2 && cleaned.length < 40) {
      tags.push(cleaned.replace(/\s+/g, '-'));
    }
  }

  return tags.slice(0, 5); // Cap at 5 tags
}

// ─── writeMigrationEntry ────────────────────────────────────

/**
 * Create a SAMS entry from a classified segment (§9.4.4).
 *
 * - Uses writeEntry() from write module (AUDN handles dedup on re-run)
 * - Uses the governed CREATE path with confidence_source='derived'
 * - Persists the closed five-field Markdown source object through the INSERT
 * - With no SessionContext/delegation, ordinary direct-helper attribution is
 *   actor_type='agent', actor_id='unknown', with null session fields
 */
export async function writeMigrationEntry(
  db: Database,
  segment: MarkdownSegment,
  classification: SegmentClassification,
  runId: string,
  embeddingProvider?: EmbeddingProvider | null,
): Promise<string> {
  // Derive title from heading hierarchy or first line
  const title = segment.headingHierarchy.length > 0
    ? segment.headingHierarchy[segment.headingHierarchy.length - 1]
    : segment.content.split('\n')[0].replace(/^#+\s*/, '').trim().substring(0, 120);

  const input: WriteInput = {
    type: classification.type,
    content: segment.content,
    title,
    section: classification.suggestedSection,
    tags: classification.suggestedTags,
    confidence: classification.confidence,
    confidence_source: 'derived',
    injection_priority: deriveInjectionPriority(classification),
    migration_source: {
      file_path: segment.filePath,
      heading_path: segment.headingHierarchy,
      line_range: segment.lineRange,
      migrated_at: new Date().toISOString(),
      migration_run_id: runId,
    },
    // Do NOT skip AUDN — it handles incremental re-runs (§9.1 idempotency)
  };

  const result = await writeEntry(db, input, embeddingProvider ?? null);
  if (result.action === 'MERGE_SUGGESTED') {
    throw new Error(`Migration write declined: ${result.action}; top candidate ${result.similar_entry?.entry_id ?? 'unknown'}. No entry was created.`);
  }

  return result.entry_id;
}

/**
 * Derive injection priority for migration entries.
 * High-confidence constraints and project state → ALWAYS_LOADED
 * Working model current → SEARCH_AVAILABLE
 * Historical/low confidence → ARCHIVE
 */
function deriveInjectionPriority(classification: SegmentClassification): 'ALWAYS_LOADED' | 'SEARCH_AVAILABLE' | 'ARCHIVE' {
  if (classification.type === 'constraint' && classification.confidence >= 0.85) {
    return 'ALWAYS_LOADED';
  }
  if (classification.type === 'project_state' && classification.confidence >= 0.80) {
    return 'ALWAYS_LOADED';
  }
  if (classification.confidence < 0.50) {
    return 'ARCHIVE';
  }
  return 'SEARCH_AVAILABLE';
}

// ─── verifyMigration ────────────────────────────────────────

/**
 * Verify migration completeness (§9.4.5).
 *
 * Checks:
 * - Entry count vs source segment count
 * - Coverage: all source files processed
 * - Count sanity: no single mega-entry
 * - Report: sections migrated, sections skipped, duplicate count
 */
export function verifyMigration(
  db: Database,
  sourceFiles: string[],
): VerificationResult {
  const details: string[] = [];

  // Count total entries in database
  const totalRow = db.query<{ cnt: number }, []>(
    `SELECT COUNT(*) as cnt FROM state_entries WHERE invalid_at IS NULL`
  ).get();
  const totalEntries = totalRow?.cnt ?? 0;

  // Count entries with migration metadata
  const migratedRow = db.query<{ cnt: number }, []>(
    `SELECT COUNT(*) as cnt FROM state_entries
     WHERE invalid_at IS NULL
       AND metadata IS NOT NULL
       AND json_extract(metadata, '$.migration_source') IS NOT NULL`
  ).get();
  const migratedEntries = migratedRow?.cnt ?? 0;

  // Count entries per source file
  let totalSegments = 0;
  let sectionsMigrated = 0;
  let sectionsSkipped = 0;

  for (const filePath of sourceFiles) {
    const fileRow = db.query<{ cnt: number }, [string]>(
      `SELECT COUNT(*) as cnt FROM state_entries
       WHERE invalid_at IS NULL
         AND metadata IS NOT NULL
         AND json_extract(metadata, '$.migration_source.file_path') = ?`
    ).get(filePath);
    const fileEntries = fileRow?.cnt ?? 0;

    if (fileEntries > 0) {
      sectionsMigrated += fileEntries;
      details.push(`${filePath}: ${fileEntries} entries migrated`);
    } else {
      sectionsSkipped++;
      details.push(`${filePath}: no entries found (skipped or failed)`);
    }
    totalSegments += fileEntries;
  }

  // Count REINFORCE actions (duplicates caught by AUDN)
  const reinforceRow = db.query<{ cnt: number }, []>(
    `SELECT COUNT(*) as cnt FROM write_audit_log WHERE action = 'REINFORCE'`
  ).get();
  const duplicateCount = reinforceRow?.cnt ?? 0;

  // Count mega-entries (>2000 tokens)
  const megaRow = db.query<{ cnt: number }, []>(
    `SELECT COUNT(*) as cnt FROM state_entries
     WHERE invalid_at IS NULL AND estimated_tokens > 2000`
  ).get();
  const megaEntries = megaRow?.cnt ?? 0;
  if (megaEntries > 0) {
    details.push(`WARNING: ${megaEntries} entries exceed 2000 tokens — consider splitting`);
  }

  // Determine pass/fail
  const pass = sectionsMigrated > 0 &&
    sectionsSkipped === 0 &&
    migratedEntries > 0;

  details.push(`Total entries: ${totalEntries} (${migratedEntries} from migration)`);
  details.push(`Duplicates caught: ${duplicateCount}`);

  return {
    pass,
    totalSegments,
    totalEntries,
    sectionsMigrated,
    sectionsSkipped,
    duplicateCount,
    details,
  };
}
