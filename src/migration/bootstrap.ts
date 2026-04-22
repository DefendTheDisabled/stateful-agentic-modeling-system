/**
 * Module 9 — Bootstrap & Project Initialization (§9.3, §6.6)
 *
 * ⚠ Migration is agent-ASSISTED — this provides support functions, not automation
 * ⚠ Greenfield: auto-initialize database, scan AGENTS.md for Tier 1 entries
 * ⚠ Cold start returns JSON contract, not bare string (HM-09-001)
 * ⚠ Resume after inactivity adjusts scoring weights per §6.6 Scenario C
 */

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { openDatabase, openInternal, loadExtensions, setPageSize } from '../core/database.js';
import { applySchema, applyVecSchema } from '../core/schema.js';
import { initializeProjectDatabase } from '../core/migrations.js';
import { openFederation, registerProject } from '../core/federation.js';
import { writeEntry } from '../write/tools.js';
import type { EmbeddingProvider, WriteInput, WriteOutput, MigrationResult } from '../types.js';
import {
  INACTIVITY_RESUME_THRESHOLD_DAYS,
  INACTIVITY_WEIGHTS,
} from '../constants.js';

// ─── Types ──────────────────────────────────────────────────

export interface BootstrapOptions {
  projectId?: string;
  projectName?: string;
  embeddingProvider?: EmbeddingProvider | null;
  /** Override workspace root for federation registration. If not set, uses env SAMS_WORKSPACE_ROOT / SAMS_DTD_ROOT. */
  workspaceRoot?: string;
  /** Skip AGENTS.md scan */
  skipAgentsScan?: boolean;
}

export interface BootstrapResult {
  dbPath: string;
  projectId: string;
  projectName: string;
  entriesCreated: number;
  federationRegistered: boolean;
  vecAvailable: boolean;
  migrationResult: MigrationResult;
  /** Entry IDs created from AGENTS.md scan */
  scannedEntryIds: string[];
}

// ─── bootstrapProject ───────────────────────────────────────

/**
 * Initialize SAMS for a project (§9.3, §6.6 Scenario B).
 *
 * 1. Create .state/ directory in project root
 * 2. Initialize database: setPageSize, applySchema, applyVecSchema (try/catch)
 * 3. Populate project_meta with required keys
 * 4. Register in federation DB (if workspace root available)
 * 5. Greenfield scan: if AGENTS.md exists, create initial Tier 1 entries
 */
export async function bootstrapProject(
  projectPath: string,
  options?: BootstrapOptions,
): Promise<BootstrapResult> {
  const absProjectPath = resolve(projectPath);

  // 1. Create .state/ directory (matches plugin path — FIX-H4)
  const stateDir = join(absProjectPath, '.state');
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true });
  }

  const dbPath = join(stateDir, 'sams.db');

  // 2. Initialize database
  const db = openDatabase(dbPath);

  // Attempt vec0 loading on internal connection
  const internalDb = openInternal(dbPath);
  const { vecLoaded } = loadExtensions(internalDb);

  // Run migrations (sets page_size if fresh, applies schema)
  const { migrationResult } = initializeProjectDatabase(db);

  // Apply vec schema if extension loaded
  let vecAvailable = vecLoaded;
  if (vecLoaded) {
    try {
      applyVecSchema(internalDb);
    } catch {
      vecAvailable = false;
    }
  }

  // Close internal connection — it was only for extension loading
  internalDb.close();

  // 3. Populate project_meta
  const projectId = options?.projectId ?? deriveProjectId(absProjectPath);
  const projectName = options?.projectName ?? basename(absProjectPath);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, '');

  const metaEntries: [string, string][] = [
    ['project_id', projectId],
    ['project_name', projectName],
    ['project_path', absProjectPath],
    ['state_source', 'sams'],
    ['migration_status', 'adopted'],
    ['schema_version', '1'],
    ['created_at', now],
    ['embedding_model', 'nomic-embed-text-v1.5'],
    ['embedding_dimensions', '768'],
    ['entry_sequence', '0'],
    ['session_counter', '0'],
    ['hook_enabled', 'true'],
  ];

  // Use INSERT OR IGNORE to not overwrite existing keys (idempotent)
  const metaStmt = db.prepare(
    `INSERT OR IGNORE INTO project_meta (key, value) VALUES (?, ?)`
  );
  for (const [key, value] of metaEntries) {
    metaStmt.run(key, value);
  }

  // 4. Register in federation DB
  let federationRegistered = false;
  const workspaceRoot = options?.workspaceRoot ?? process.env.SAMS_WORKSPACE_ROOT ?? process.env.SAMS_DTD_ROOT;
  if (workspaceRoot) {
    try {
      const fedDb = openFederation(workspaceRoot);
      registerProject(fedDb, projectId, absProjectPath, projectName);
      fedDb.close();
      federationRegistered = true;
    } catch {
      // Federation registration is optional — don't fail bootstrap
    }
  }

  // 5. Greenfield scan: AGENTS.md → Tier 1 entries
  const scannedEntryIds: string[] = [];
  let entriesCreated = 0;

  if (!options?.skipAgentsScan) {
    const agentsPath = join(absProjectPath, 'AGENTS.md');
    if (existsSync(agentsPath)) {
      try {
        const agentsContent = readFileSync(agentsPath, 'utf-8');
        const scanned = await scanAgentsFile(
          db,
          agentsContent,
          options?.embeddingProvider ?? null,
        );
        entriesCreated = scanned.entriesCreated;
        scannedEntryIds.push(...scanned.entryIds);
      } catch {
        // AGENTS.md scan is best-effort
      }
    }
  }

  db.close();

  return {
    dbPath,
    projectId,
    projectName,
    entriesCreated,
    federationRegistered,
    vecAvailable,
    migrationResult,
    scannedEntryIds,
  };
}

// ─── AGENTS.md Scanner ──────────────────────────────────────

interface ScanResult {
  entriesCreated: number;
  entryIds: string[];
}

/**
 * Scan AGENTS.md and create initial Tier 1 entries (§6.6 Scenario B, §9.3).
 *
 * Creates entries for:
 * - Project overview (always, from first section)
 * - Build/test commands (if "Build/Lint/Test" or similar section found)
 * - File conventions (if "File Conventions" section found)
 */
async function scanAgentsFile(
  db: Database,
  content: string,
  embeddingProvider: EmbeddingProvider | null,
): Promise<ScanResult> {
  const entryIds: string[] = [];

  // Extract project overview — content before first ## heading or first ~500 chars
  const overviewContent = extractOverview(content);
  if (overviewContent) {
    const result = await writeEntry(db, {
      type: 'project_state',
      title: 'Project Overview',
      content: overviewContent,
      section: 'project-state',
      injection_priority: 'ALWAYS_LOADED',
      confidence: 0.90,
      confidence_source: 'derived',
      foundational: true,
      tags: ['project-overview', 'bootstrap'],
      skip_audn: true, // First run, no need for dedup
    }, embeddingProvider);
    if (result.action === 'CREATE') {
      // Bootstrap entries are system-generated (FIX-M-MIGRATION-ACTOR)
      db.run(`UPDATE state_entries SET actor_type = 'system' WHERE entry_id = ?`, [result.entry_id]);
      entryIds.push(result.entry_id);
    }
  }

  // Extract build/test commands
  const buildContent = extractSection(content, /^##\s+Build[\s\/]*(Lint|Test|Commands)/im);
  if (buildContent) {
    const result = await writeEntry(db, {
      type: 'project_state',
      title: 'Build & Test Commands',
      content: buildContent,
      section: 'project-state',
      injection_priority: 'ALWAYS_LOADED',
      confidence: 0.90,
      confidence_source: 'derived',
      foundational: true,
      tags: ['build-commands', 'bootstrap'],
      skip_audn: true,
    }, embeddingProvider);
    if (result.action === 'CREATE') {
      db.run(`UPDATE state_entries SET actor_type = 'system' WHERE entry_id = ?`, [result.entry_id]);
      entryIds.push(result.entry_id);
    }
  }

  // Extract file conventions
  const conventionsContent = extractSection(content, /^##\s+File\s+Conventions/im);
  if (conventionsContent) {
    const result = await writeEntry(db, {
      type: 'project_state',
      title: 'File Conventions',
      content: conventionsContent,
      section: 'project-state',
      injection_priority: 'ALWAYS_LOADED',
      confidence: 0.90,
      confidence_source: 'derived',
      foundational: true,
      tags: ['file-conventions', 'bootstrap'],
      skip_audn: true,
    }, embeddingProvider);
    if (result.action === 'CREATE') {
      db.run(`UPDATE state_entries SET actor_type = 'system' WHERE entry_id = ?`, [result.entry_id]);
      entryIds.push(result.entry_id);
    }
  }

  return {
    entriesCreated: entryIds.length,
    entryIds,
  };
}

/**
 * Extract project overview from AGENTS.md.
 * Takes the first heading + content before the second ## heading.
 */
function extractOverview(content: string): string | null {
  const lines = content.split('\n');
  let inOverview = false;
  let overview = '';
  let h2Count = 0;

  for (const line of lines) {
    if (/^#\s+/.test(line)) {
      // H1 — start of overview
      inOverview = true;
      overview += line + '\n';
      continue;
    }
    if (/^##\s+/.test(line)) {
      h2Count++;
      if (h2Count > 1) break;
      // Include first H2 section (typically "Repository Overview")
      inOverview = true;
      overview += line + '\n';
      continue;
    }
    if (inOverview) {
      overview += line + '\n';
    }
  }

  const trimmed = overview.trim();
  return trimmed.length > 10 ? trimmed : null;
}

/**
 * Extract a section matching a heading pattern from markdown content.
 * Returns content from the matching heading to the next heading of same or higher level.
 */
function extractSection(content: string, headingPattern: RegExp): string | null {
  const lines = content.split('\n');
  let capturing = false;
  let captureLevel = 0;
  let section = '';

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,6})\s+/);

    if (capturing) {
      if (headingMatch && headingMatch[1].length <= captureLevel) {
        break; // Hit a heading of same or higher level
      }
      section += line + '\n';
    } else if (headingPattern.test(line)) {
      capturing = true;
      captureLevel = headingMatch ? headingMatch[1].length : 2;
      section += line + '\n';
    }
  }

  const trimmed = section.trim();
  return trimmed.length > 10 ? trimmed : null;
}

// ─── resumeAfterInactivity ──────────────────────────────────

/**
 * Adjust accessibility weights for resume after inactivity (§6.6 Scenario C).
 *
 * When a project resumes after >14 days of inactivity:
 * 1. Adjust scoring weights: increase storage_strength weight (0.20→0.35),
 *    decrease retrieval_strength weight (0.40→0.25)
 * 2. Suppress entries with storage_strength < 1.5 from Tier 2 auto-load
 * 3. Flag stale Tier 1 entries (last confirmed >30 days ago)
 * 4. Update project_meta with resume timestamp
 *
 * NOTE: Weight adjustment is stored in project_meta for the scoring pipeline
 * to pick up. The actual weight application happens in the scoring CTE at query time.
 */
export function resumeAfterInactivity(db: Database, daysSinceLastActive: number): void {
  if (daysSinceLastActive < INACTIVITY_RESUME_THRESHOLD_DAYS) {
    return; // No adjustment needed
  }

  const now = new Date().toISOString().replace(/\.\d{3}Z$/, '');

  // Store adjusted weights in project_meta for the scoring pipeline
  const adjustedWeights = JSON.stringify(INACTIVITY_WEIGHTS);

  db.exec('BEGIN IMMEDIATE');
  try {
    // Update or insert weight overrides
    db.run(
      `INSERT OR REPLACE INTO project_meta (key, value, modified_at)
       VALUES ('scoring_weight_override', ?, datetime('now'))`,
      [adjustedWeights]
    );

    // Record resume event
    db.run(
      `INSERT OR REPLACE INTO project_meta (key, value, modified_at)
       VALUES ('last_resume_at', ?, datetime('now'))`,
      [now]
    );

    // Record days since last active
    db.run(
      `INSERT OR REPLACE INTO project_meta (key, value, modified_at)
       VALUES ('resume_inactivity_days', ?, datetime('now'))`,
      [String(daysSinceLastActive)]
    );

    // Flag stale Tier 1 entries (last confirmed >30 days ago)
    db.run(
      `UPDATE state_entries
       SET metadata = json_set(COALESCE(metadata, '{}'), '$.stale_flag', 'true')
       WHERE injection_priority = 'ALWAYS_LOADED'
         AND invalid_at IS NULL
         AND modified_at < datetime('now', '-30 days')`
    );

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ─── Helpers ────────────────────────────────────────────────

/**
 * Derive a project ID from the project path.
 * Uses the directory name, sanitized to alphanumeric + dash + underscore.
 */
function deriveProjectId(projectPath: string): string {
  const name = basename(projectPath);
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}
