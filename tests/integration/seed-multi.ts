/**
 * Multi-Entry Seed Script
 *
 * Creates a .state/sams.db with 6 diverse entries covering key scoring dimensions.
 * Used for Phase 2 testing: injection ranking, type diversity, status exclusion.
 *
 * Usage:
 *   bun run tests/integration/seed-multi.ts <project-path>
 */

import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { applyConnectionPragmas, setPageSize } from '../../src/core/database.js';
import { applySchema } from '../../src/core/schema.js';
import { runMigrations } from '../../src/core/migrations.js';
import { requireLiveDbConfirmation } from './live-db-guard.js';

const projectPath = process.argv[2];
if (!projectPath) {
  console.error('Usage: bun run tests/integration/seed-multi.ts <project-path> --i-understand-this-modifies-live-db');
  process.exit(1);
}

requireLiveDbConfirmation('seed-multi.ts');

const resolvedPath = resolve(projectPath);
const stateDir = join(resolvedPath, '.state');
if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true });

const dbPath = join(stateDir, 'sams.db');
const isNew = !existsSync(dbPath);
const db = new Database(dbPath, { create: true });
applyConnectionPragmas(db);
if (isNew) setPageSize(db);

const migrationResult = runMigrations(db);
if (!migrationResult.success) { console.error('Migration failed'); process.exit(1); }

// Seed project_meta
const metaDefaults: [string, string][] = [
  ['project_id', 'sams-test-project'],
  ['project_name', 'SAMS Test Project'],
  ['schema_version', '1'],
  ['session_counter', '0'],
  ['entry_sequence', '6'],
  ['hook_enabled', 'true'],
  ['current_phase', 'implementation'],
];
for (const [key, value] of metaDefaults) {
  db.query("INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))").run(key, value);
}
// Set current_phase (may already exist, force update)
db.query("INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('current_phase', 'implementation', datetime('now'))").run();

const ENTRIES = [
  {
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
  },
  {
    entry_id: 'test:arch-1',
    type: 'working_model',
    title: 'Architecture uses SQLite for persistence',
    content: 'The system architecture relies on SQLite with WAL mode for all persistent storage. This choice enables offline operation, zero-dependency deployment, and cross-platform compatibility. FTS5 provides full-text search, sqlite-vec provides vector operations when AVX2 is available.',
    section: 'architecture',
    injection_priority: 'SEARCH_AVAILABLE',
    confidence: 0.90,
    epistemic_status: 'verified',
    foundational: 1,
    tags: '["architecture","sqlite","database","persistence"]',
  },
  {
    entry_id: 'test:constraint-1',
    type: 'constraint',
    title: 'Must support offline operation',
    content: 'The system must function without network connectivity. All core operations (state read, write, search, injection, activation) must work offline. Only cross-project federation and embedding model download require network access.',
    section: 'constraints',
    injection_priority: 'SEARCH_AVAILABLE',
    confidence: 0.95,
    epistemic_status: 'verified',
    foundational: 1,
    tags: '["constraint","offline","requirement"]',
  },
  {
    entry_id: 'test:decision-1',
    type: 'decision',
    title: 'Chose hybrid search over pure keyword',
    content: 'Decision: Use hybrid search (FTS5 keyword + vec0 semantic + importance score, fused via RRF). Rejected pure keyword (misses paraphrased concepts) and pure semantic (misses exact technical terms). Sensitivity: if embedding quality degrades, fall back to FTS5-only. Reversibility: two-way door.',
    section: 'decisions',
    injection_priority: 'SEARCH_AVAILABLE',
    confidence: 0.85,
    epistemic_status: 'asserted',
    foundational: 0,
    tags: '["decision","search","architecture"]',
  },
  {
    entry_id: 'test:obs-1',
    type: 'observation',
    title: 'Performance degrades above 10K entries',
    content: 'Observed: injection pipeline latency increases noticeably above 10,000 state entries. The scoring CTE becomes the bottleneck. Mitigation: partition queries by section, add index on (type, invalid_at). Not yet critical — current projects have <500 entries.',
    section: 'observations',
    injection_priority: 'SEARCH_AVAILABLE',
    confidence: 0.60,
    epistemic_status: 'asserted',
    foundational: 0,
    tags: '["performance","observation","scaling"]',
  },
  {
    entry_id: 'test:superseded-1',
    type: 'observation',
    title: 'Superseded: Old architecture note',
    content: 'The system originally used flat files for storage. This has been superseded by the SQLite architecture decision.',
    section: 'observations',
    injection_priority: 'SEARCH_AVAILABLE',
    confidence: 0.40,
    epistemic_status: 'asserted',
    foundational: 0,
    tags: '["superseded","old"]',
    invalid_at: "datetime('now')", // Mark as superseded
  },
];

const insertStmt = db.prepare(`
  INSERT OR IGNORE INTO state_entries (
    entry_id, type, title, content, section,
    injection_priority, confidence, epistemic_status, foundational,
    tags, actor_type, actor_id, storage_strength, retrieval_strength,
    confidence_source, created_at, modified_at, invalid_at
  ) VALUES (
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?,
    ?, 'system', 'seed-multi-script', 0.5, 1.0,
    'explicit', datetime('now'), datetime('now'), ?
  )
`);

let inserted = 0;
for (const e of ENTRIES) {
  const existing = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(e.entry_id);
  if (existing) continue;

  insertStmt.run(
    e.entry_id, e.type, e.title, e.content, e.section,
    e.injection_priority, e.confidence, e.epistemic_status, e.foundational,
    e.tags,
    ('invalid_at' in e ? (e as any).invalid_at : null) as string | null,
  );
  inserted++;
}

console.log(`Seeded ${inserted} entries (${ENTRIES.length - inserted} already existed)`);
console.log(`Total entries: ${db.query<{ c: number }, []>('SELECT COUNT(*) as c FROM state_entries').get()?.c}`);

// Show what should inject
const injectable = db.query<{ entry_id: string; type: string; title: string; injection_priority: string }, []>(
  "SELECT entry_id, type, title, injection_priority FROM state_entries WHERE invalid_at IS NULL ORDER BY injection_priority DESC, confidence DESC"
).all();
console.log('\nInjectable entries (not superseded):');
for (const e of injectable) {
  console.log(`  [${e.injection_priority}] ${e.entry_id}: ${e.title} (${e.type})`);
}

const superseded = db.query<{ entry_id: string }, []>(
  "SELECT entry_id FROM state_entries WHERE invalid_at IS NOT NULL"
).all();
if (superseded.length > 0) {
  console.log(`\nSuperseded (should NOT inject): ${superseded.map(e => e.entry_id).join(', ')}`);
}

db.close();
console.log('\nDone.');
