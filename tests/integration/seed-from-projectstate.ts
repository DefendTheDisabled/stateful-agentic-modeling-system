/**
 * Real-Data Seed Script — Migration Bootstrap from project-state.md
 *
 * Runs SAMS migration tools against a real project-state.md to populate
 * sams.db with actual state entries segmented from the markdown source.
 * Used for injection quality assessment (CP-023 / SPEC Appendix T.5.4).
 *
 * Usage:
 *   bun run tests/integration/seed-from-projectstate.ts <project-path>
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { applyConnectionPragmas, setPageSize } from '../../src/core/database.js';
import { applySchema } from '../../src/core/schema.js';
import { runMigrations } from '../../src/core/migrations.js';
import { segmentMarkdown, classifySegment, writeMigrationEntry } from '../../src/migration/migrator.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { requireLiveDbConfirmation } from './live-db-guard.js';

const projectPath = process.argv[2];
if (!projectPath) {
  console.error('Usage: bun run tests/integration/seed-from-projectstate.ts <project-path> --i-understand-this-modifies-live-db');
  process.exit(1);
}

requireLiveDbConfirmation('seed-from-projectstate.ts');

const resolvedPath = resolve(projectPath);
const projectStatePath = join(resolvedPath, 'project-state.md');
if (!existsSync(projectStatePath)) {
  console.error(`Error: project-state.md not found at: ${projectStatePath}`);
  process.exit(1);
}

// Create database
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
  ['project_name', 'SAMS Test Project (Real Data)'],
  ['schema_version', '1'],
  ['session_counter', '0'],
  ['entry_sequence', '0'],
  ['hook_enabled', 'true'],
];
for (const [key, value] of metaDefaults) {
  db.query("INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime('now'))").run(key, value);
}

// Read and segment project-state.md
console.log(`Reading: ${projectStatePath}`);
const content = readFileSync(projectStatePath, 'utf-8');
const lines = content.split('\n').length;
console.log(`Lines: ${lines}`);

const segments = segmentMarkdown(content, projectStatePath);
console.log(`Segments found: ${segments.length}`);

// Classify and write each segment
const embeddingProvider = new MockEmbeddingProvider();
let written = 0;
let skipped = 0;
let errors = 0;

for (const segment of segments) {
  // Skip very small segments (less than 30 chars of content)
  if (segment.content.trim().length < 30) {
    skipped++;
    continue;
  }

  const classification = classifySegment(segment);

  try {
    const runId = `migration-${Date.now()}`;
    const entryId = await writeMigrationEntry(db, segment, classification, runId, embeddingProvider);
    written++;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // AUDN duplicates are expected on re-runs
    if (msg.includes('DUPLICATE') || msg.includes('NEAR_DUPLICATE')) {
      skipped++;
    } else {
      errors++;
      if (errors <= 3) {
        console.error(`Error writing segment [${segment.headingHierarchy.join(' > ')}]:`, msg);
      }
    }
  }
}

console.log(`\nMigration complete:`);
console.log(`  Written: ${written}`);
console.log(`  Skipped: ${skipped} (too small or duplicate)`);
console.log(`  Errors:  ${errors}`);

// Summary of what's in the database
const totalEntries = db.query<{ c: number }, []>('SELECT COUNT(*) as c FROM state_entries WHERE invalid_at IS NULL').get()?.c ?? 0;
const byType = db.query<{ type: string; c: number }, []>(
  'SELECT type, COUNT(*) as c FROM state_entries WHERE invalid_at IS NULL GROUP BY type ORDER BY c DESC'
).all();
const byPriority = db.query<{ injection_priority: string; c: number }, []>(
  'SELECT injection_priority, COUNT(*) as c FROM state_entries WHERE invalid_at IS NULL GROUP BY injection_priority ORDER BY c DESC'
).all();

console.log(`\nDatabase state:`);
console.log(`  Total valid entries: ${totalEntries}`);
console.log(`  By type:`);
for (const row of byType) console.log(`    ${row.type}: ${row.c}`);
console.log(`  By priority:`);
for (const row of byPriority) console.log(`    ${row.injection_priority}: ${row.c}`);

// Show estimated injection budget usage
const tokenSum = db.query<{ total: number }, []>(
  "SELECT COALESCE(SUM(estimated_tokens), 0) as total FROM state_entries WHERE invalid_at IS NULL"
).get()?.total ?? 0;
console.log(`  Total estimated tokens: ${tokenSum} (budget: 25,000)`);

db.close();
console.log(`\nDatabase: ${dbPath}`);
console.log('Done.');
