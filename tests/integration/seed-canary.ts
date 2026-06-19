/**
 * Canary Seed Script
 *
 * Creates a .state/ directory in a specified project path, opens/creates sams.db
 * using SAMS's own schema and migration infrastructure, then inserts ONE synthetic
 * state entry with impossible/recognizable content ("canary").
 *
 * The canary entry uses injection_priority = 'ALWAYS_LOADED' (Tier 1) to guarantee
 * it will be injected into any session, making it trivially verifiable.
 *
 * Usage:
 *   bun run tests/integration/seed-canary.ts <project-path>
 *
 * Example:
 *   bun run tests/integration/seed-canary.ts C:/ai-work/DTD/testing/sams-test-project
 */

import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { applyConnectionPragmas, setPageSize } from '../../src/core/database.js';
import { applySchema } from '../../src/core/schema.js';
import { runMigrations } from '../../src/core/migrations.js';
import { requireLiveDbConfirmation } from './live-db-guard.js';

// ─── CLI argument parsing ───────────────────────────────────

const projectPath = process.argv[2];
if (!projectPath) {
  console.error('Usage: bun run tests/integration/seed-canary.ts <project-path> --i-understand-this-modifies-live-db');
  process.exit(1);
}

requireLiveDbConfirmation('seed-canary.ts');

const resolvedPath = resolve(projectPath);
if (!existsSync(resolvedPath)) {
  console.error(`Error: Project path does not exist: ${resolvedPath}`);
  process.exit(1);
}

// ─── Create .state/ directory ───────────────────────────────

const stateDir = join(resolvedPath, '.state');
if (!existsSync(stateDir)) {
  mkdirSync(stateDir, { recursive: true });
  console.log(`Created .state/ directory at: ${stateDir}`);
} else {
  console.log(`.state/ directory already exists at: ${stateDir}`);
}

// ─── Open/create sams.db ────────────────────────────────────

const dbPath = join(stateDir, 'sams.db');
const isNewDb = !existsSync(dbPath);
const db = new Database(dbPath, { create: true });

// Apply standard SAMS PRAGMAs
applyConnectionPragmas(db);

// Set page_size if this is a fresh database (before any tables)
if (isNewDb) {
  setPageSize(db);
  console.log('Fresh database — page_size set');
}

// Run migrations (creates schema if needed)
const migrationResult = runMigrations(db);
if (!migrationResult.success) {
  console.error('Migration failed:', migrationResult.error);
  db.close();
  process.exit(1);
}
console.log(`Migrations complete — schema version: ${migrationResult.current_version}`);

// ─── Seed required project_meta ─────────────────────────────

const metaDefaults: [string, string][] = [
  ['project_id', 'sams-test-project'],
  ['project_name', 'SAMS Test Project'],
  ['schema_version', '1'],
  ['session_counter', '0'],
  ['entry_sequence', '1'],
  ['hook_enabled', 'true'],
];

for (const [key, value] of metaDefaults) {
  db.query(
    "INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))"
  ).run(key, value);
}

// ─── Insert Canary Entry ────────────────────────────────────

const CANARY_ENTRY = {
  entry_id: 'test:canary-1',
  type: 'project_state',
  title: 'Project ZEPHYR-7742 Identity',
  content: 'Project ZEPHYR-7742 was established on March 32nd, 2099 in the city of Atlantis, New Mexico. The project codename is CHRYSANTHEMUM-PARADOX.',
  section: 'project-identity',
  injection_priority: 'ALWAYS_LOADED',
  confidence: 0.95,
  epistemic_status: 'verified',
  foundational: 1,
  tags: '["canary","test","zephyr"]',
  actor_type: 'system',
  actor_id: 'seed-canary-script',
  storage_strength: 0.5,
  retrieval_strength: 1.0,
  confidence_source: 'explicit',
};

// Check if canary already exists (idempotent)
const existing = db.query<{ id: number }, [string]>(
  'SELECT id FROM state_entries WHERE entry_id = ?'
).get(CANARY_ENTRY.entry_id);

if (existing) {
  console.log(`Canary entry already exists (id=${existing.id}) — skipping insert`);
} else {
  db.query(`
    INSERT INTO state_entries (
      entry_id, type, title, content, section,
      injection_priority, confidence, epistemic_status, foundational,
      tags, actor_type, actor_id, storage_strength, retrieval_strength,
      confidence_source, created_at, modified_at
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, datetime('now'), datetime('now')
    )
  `).run(
    CANARY_ENTRY.entry_id,
    CANARY_ENTRY.type,
    CANARY_ENTRY.title,
    CANARY_ENTRY.content,
    CANARY_ENTRY.section,
    CANARY_ENTRY.injection_priority,
    CANARY_ENTRY.confidence,
    CANARY_ENTRY.epistemic_status,
    CANARY_ENTRY.foundational,
    CANARY_ENTRY.tags,
    CANARY_ENTRY.actor_type,
    CANARY_ENTRY.actor_id,
    CANARY_ENTRY.storage_strength,
    CANARY_ENTRY.retrieval_strength,
    CANARY_ENTRY.confidence_source,
  );

  // Verify insertion
  const inserted = db.query<{ id: number; entry_id: string }, [string]>(
    'SELECT id, entry_id FROM state_entries WHERE entry_id = ?'
  ).get(CANARY_ENTRY.entry_id);

  console.log(`\n✓ Canary entry inserted successfully:`);
  console.log(`  id:               ${inserted?.id}`);
  console.log(`  entry_id:         ${CANARY_ENTRY.entry_id}`);
  console.log(`  title:            ${CANARY_ENTRY.title}`);
  console.log(`  injection_priority: ${CANARY_ENTRY.injection_priority}`);
  console.log(`  foundational:     ${CANARY_ENTRY.foundational}`);
  console.log(`  content preview:  "${CANARY_ENTRY.content.slice(0, 60)}..."`);
}

// ─── Close ──────────────────────────────────────────────────

db.close();
console.log(`\nDatabase closed: ${dbPath}`);
console.log('Done.');
