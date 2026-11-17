/**
 * Module 9 — Markdown Export (§9.6)
 *
 * ⚠ Export has no round-trip guarantee — metadata loss acknowledged in header
 * ⚠ .sams-export.md suffix prevents reingestion (Decision 41)
 * ⚠ Exports stored in .state/export/ within project directory
 * ⚠ Entries that don't fit canonical ACF headings go under "Additional State"
 */

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { EntryType } from '../types.js';
import { ENTRY_TYPES, isActiveEntryType } from '../types.js';
import { contentMarker, parseStoredLinks, type StoredLink } from '../core/entry-links.js';
import { journalHasLinks } from '../write/history.js';

const ACTIVE_ENTRY_TYPE_SQL_LIST = ENTRY_TYPES.map(type => `'${type}'`).join(', ');

// ─── Types ──────────────────────────────────────────────────

export interface ExportOptions {
  /** Include archived (invalidated) entries */
  includeArchived?: boolean;
  /** Filter by section */
  section?: string;
  /** Filter by type */
  type?: EntryType;
}

export interface ExportStats {
  entryCount: number;
  sectionCount: number;
  typeBreakdown: Record<string, number>;
  archivedCount: number;
}

// ─── Row types ──────────────────────────────────────────────

interface ExportEntryRow {
  entry_id: string;
  type: string;
  section: string | null;
  title: string | null;
  content: string;
  confidence: number;
  epistemic_status: string;
  tags: string | null;
  created_at: string;
  modified_at: string;
  invalid_at: string | null;
  injection_priority: string;
  foundational: number;
  /** CP-stm-128: the stored links JSON; NULL for none, and NULL on a database without the column. */
  links: string | null;
}

// ─── Section mapping ────────────────────────────────────────

/** Map SAMS entry types to canonical ACF markdown sections */
const TYPE_TO_SECTION: Record<string, string> = {
  project_state: 'Project State',
  working_model: 'Working Model',
  decision: 'Major Decisions',
  constraint: 'Verified Facts & Constraints',
  agent_state: 'Agent State',
  todo: 'Active TODOs',
  observation: 'Observations',
  guide: 'Guides',
};

// ─── exportToMarkdown ───────────────────────────────────────

/**
 * Export SAMS entries to markdown format (§9.6).
 *
 * - Query all current (non-archived) entries for project
 * - Group by section, then by type within section
 * - Render as markdown with header, warning, entries, footer
 */
export function exportToMarkdown(
  db: Database,
  projectId: string,
  options?: ExportOptions,
): string {
  const now = new Date().toISOString();

  // Get project info
  const projectNameRow = db.query<{ value: string }, []>(
    `SELECT value FROM project_meta WHERE key = 'project_name'`
  ).get();
  const projectName = projectNameRow?.value ?? projectId;

  // Build query
  const conditions: string[] = [];
  const params: any[] = [];

  conditions.push(`type IN (${ACTIVE_ENTRY_TYPE_SQL_LIST})`);

  if (!options?.includeArchived) {
    conditions.push('invalid_at IS NULL');
  }

  if (options?.section) {
    conditions.push('section = ?');
    params.push(options.section);
  }

  if (options?.type) {
    conditions.push('type = ?');
    params.push(options.type);
  }

  const whereClause = conditions.length > 0
    ? `WHERE ${conditions.join(' AND ')}`
    : '';

  const entries = db.query<ExportEntryRow, any[]>(
    `SELECT entry_id, type, section, title, content, confidence,
            epistemic_status, tags, created_at, modified_at, invalid_at,
            injection_priority, foundational, ${journalHasLinks(db) ? 'links' : 'NULL AS links'}
     FROM state_entries
     ${whereClause}
     ORDER BY
       CASE type
         WHEN 'constraint' THEN 1
         WHEN 'project_state' THEN 2
         WHEN 'working_model' THEN 3
         WHEN 'decision' THEN 4
         WHEN 'agent_state' THEN 5
         WHEN 'todo' THEN 6
          WHEN 'observation' THEN 7
          WHEN 'guide' THEN 8
          ELSE 9
        END,
       modified_at DESC, entry_id ASC`
  ).all(...params).filter(entry => isActiveEntryType(entry.type));

  // Compute statistics
  const stats = computeStats(entries);

  // Group entries by type → section
  const grouped = groupByType(entries);

  // Render markdown
  let md = '';

  // ─── Header ─────────────────────────────────────────────
  md += `# ${projectName} — State Export\n\n`;
  md += `> **Generated from SAMS database. Timestamp: ${now}. Source: project_id=${projectId}. NOT manually editable.**\n`;
  md += `>\n`;
  md += `> **WARNING: This is a readable snapshot, NOT designed for re-ingestion. The export→import cycle may lose metadata (tags, triggers, confidence, temporal precision) that has no markdown representation.**\n\n`;
  md += `---\n\n`;

  // ─── Sections ───────────────────────────────────────────
  for (const [type, typeEntries] of grouped) {
    const sectionName = TYPE_TO_SECTION[type] ?? 'Additional State';
    md += `## ${sectionName}\n\n`;

    for (const entry of typeEntries) {
      md += renderEntry(entry);
    }
  }

  // ─── Footer ─────────────────────────────────────────────
  md += `---\n\n`;
  md += `## Export Statistics\n\n`;
  md += `| Metric | Value |\n`;
  md += `|--------|-------|\n`;
  md += `| Total entries | ${stats.entryCount} |\n`;
  md += `| Sections | ${stats.sectionCount} |\n`;
  md += `| Archived entries | ${stats.archivedCount} |\n`;

  for (const [type, count] of Object.entries(stats.typeBreakdown)) {
    md += `| Type: ${type} | ${count} |\n`;
  }

  md += `\n*Export generated at ${now}*\n`;

  return md;
}

// ─── exportToFile ───────────────────────────────────────────

/**
 * Export to file with .sams-export.md suffix (§9.6, Decision 41).
 *
 * - File path: {outputDir || '.state/export'}/{projectId}-{timestamp}.sams-export.md
 * - Creates output directory if needed
 * - Returns the file path
 */
export function exportToFile(
  db: Database,
  projectId: string,
  outputDir?: string,
  options?: ExportOptions,
): string {
  const markdown = exportToMarkdown(db, projectId, options);

  // Determine output directory
  let outDir: string;
  if (outputDir) {
    outDir = resolve(outputDir);
  } else {
    // Get project path from project_meta
    const pathRow = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'project_path'`
    ).get();
    const projectPath = pathRow?.value ?? '.';
    outDir = join(projectPath, '.state', 'export');
  }

  // Create directory if needed
  if (!existsSync(outDir)) {
    mkdirSync(outDir, { recursive: true });
  }

  // Generate filename with timestamp
  const timestamp = new Date().toISOString()
    .replace(/[:.]/g, '-')
    .replace('T', '_')
    .slice(0, 19);
  const filename = `${projectId}-${timestamp}.sams-export.md`;
  const filePath = join(outDir, filename);

  writeFileSync(filePath, markdown, 'utf-8');

  // Update last_export_at in project_meta
  try {
    db.run(
      `INSERT OR REPLACE INTO project_meta (key, value, modified_at)
       VALUES ('last_export_at', ?, datetime('now'))`,
      [new Date().toISOString()]
    );
  } catch {
    // Non-critical — don't fail export
  }

  return filePath;
}

// ─── Helpers ────────────────────────────────────────────────

/**
 * Group entries by type, preserving type order.
 */
function groupByType(entries: ExportEntryRow[]): Map<string, ExportEntryRow[]> {
  const grouped = new Map<string, ExportEntryRow[]>();

  for (const entry of entries) {
    const type = entry.type;
    if (!grouped.has(type)) {
      grouped.set(type, []);
    }
    grouped.get(type)!.push(entry);
  }

  return grouped;
}

/**
 * Render a single entry as markdown.
 */
function renderEntry(entry: ExportEntryRow): string {
  let md = '';

  // Title
  const title = entry.title ?? `[${entry.entry_id}]`;
  md += `### ${title}\n\n`;

  // Metadata line
  const metaParts: string[] = [];
  metaParts.push(`ID: ${entry.entry_id}`);
  metaParts.push(`Confidence: ${entry.confidence.toFixed(2)}`);
  if (entry.epistemic_status !== 'asserted') {
    metaParts.push(`Status: ${entry.epistemic_status}`);
  }
  if (entry.foundational) {
    metaParts.push('**Foundational**');
  }
  if (entry.injection_priority === 'ALWAYS_LOADED') {
    metaParts.push('Tier: ALWAYS_LOADED');
  }

  // Parse and display tags
  if (entry.tags) {
    try {
      const tags = JSON.parse(entry.tags);
      if (Array.isArray(tags) && tags.length > 0) {
        metaParts.push(`Tags: ${tags.join(', ')}`);
      }
    } catch { /* ignore parse errors */ }
  }

  md += `*${metaParts.join(' | ')}*\n\n`;

  // CP-stm-128 C5 (§3.8): one line per link after the metadata line; none for an entry without links.
  md += renderLinks(entry);

  // Content
  md += entry.content + '\n\n';

  // Archived indicator
  if (entry.invalid_at) {
    md += `> ⚠ **Archived** at ${entry.invalid_at}\n\n`;
  }

  return md;
}

/**
 * CP-stm-128: the links block. Each line gives the relation, the target's kind and the target as written, `at`, `quote`,
 * `checked` and `note` where given, and `carried` where the link was not given for the entry's current text. A stored value
 * that is not a list of links (an edit outside SAMS) is said to be unreadable rather than skipped.
 */
function renderLinks(entry: ExportEntryRow): string {
  let links: StoredLink[];
  try { links = parseStoredLinks(entry.links, entry.entry_id); } catch { return '*Links: unreadable*\n\n'; }
  if (!links.length) return '';
  const marker = contentMarker(entry.content);
  const lines = links.map(link => {
    const target = link.kind === 'citation' ? link.text : link.written ?? (link.kind === 'entry' ? `${link.project}:${link.n}` : link.path);
    const parts = [`${link.rel} ${link.kind} ${target}`];
    if (link.at !== undefined) parts.push(`at: ${link.at}`);
    if (link.quote !== undefined) parts.push(`quote: "${link.quote}"`);
    if (link.checked !== undefined) parts.push(`checked: ${link.checked}`);
    if (link.note !== undefined) parts.push(`note: ${link.note}`);
    if (link.given_for !== marker) parts.push('carried');
    return `- ${parts.join('; ')}`;
  });
  return `Links:\n${lines.join('\n')}\n\n`;
}

/**
 * Compute export statistics.
 */
function computeStats(entries: ExportEntryRow[]): ExportStats {
  const typeBreakdown: Record<string, number> = {};
  const sections = new Set<string>();
  let archivedCount = 0;

  for (const entry of entries) {
    typeBreakdown[entry.type] = (typeBreakdown[entry.type] ?? 0) + 1;
    if (entry.section) sections.add(entry.section);
    if (entry.invalid_at) archivedCount++;
  }

  return {
    entryCount: entries.length,
    sectionCount: sections.size,
    typeBreakdown,
    archivedCount,
  };
}
