/**
 * Check and optionally clean cross-project session contamination in a project's sams.db.
 * Usage: bun run scripts/check-contamination.ts <project-state-dir> [--clean]
 */
import { Database } from 'bun:sqlite';
import path from 'path';
import { loadExtensions } from '../src/core/database.js';

const OPENCODE_DB = 'C:/ai-work/DTD/test-home/share/opencode/opencode.db';

const stateDir = process.argv[2];
const doClean = process.argv.includes('--clean');

if (!stateDir) {
  console.error('Usage: bun run scripts/check-contamination.ts <project-state-dir> [--clean]');
  process.exit(1);
}

const samsDbPath = path.join(stateDir, 'sams.db');
const samsDb = doClean
  ? new Database(samsDbPath)
  : new Database(samsDbPath, { readonly: true });
const ocDb = new Database(OPENCODE_DB, { readonly: true });

// Get all indexed session IDs
const samsSessionIds = samsDb.query<{ session_id: string }, []>(
  'SELECT DISTINCT session_id FROM session_message_embeddings'
).all();
console.log(`Sessions indexed in sams.db: ${samsSessionIds.length}`);

if (samsSessionIds.length === 0) {
  console.log('No session indexes found.');
  process.exit(0);
}

// Get OpenCode projects
const projects = ocDb.query<{ id: string; worktree: string }, []>(
  'SELECT id, worktree FROM project'
).all();

// Determine which project this sams.db belongs to by matching stateDir
const projectDir = path.resolve(stateDir, '..');
const thisProject = projects.find(p => {
  const normalized = path.resolve(p.worktree);
  return normalized === projectDir;
});

if (!thisProject) {
  console.error(`Could not find OpenCode project for directory: ${projectDir}`);
  console.log('Known projects:');
  for (const p of projects) console.log(`  ${p.id} -> ${p.worktree}`);
  process.exit(1);
}

const projectName = path.basename(thisProject.worktree);
console.log(`This project: ${projectName} (${thisProject.id})`);

// Check each session
const byProject: Record<string, number> = {};
const contaminatedIds: string[] = [];

for (const s of samsSessionIds) {
  const session = ocDb.query<{ project_id: string }, [string]>(
    'SELECT project_id FROM session WHERE id = ?'
  ).get(s.session_id);

  const pid = session ? session.project_id : 'DELETED';
  const isOurs = session && session.project_id === thisProject.id;
  const proj = projects.find(p => p.id === pid);
  const name = proj ? path.basename(proj.worktree) : pid;

  byProject[name] = (byProject[name] || 0) + 1;
  if (!isOurs) contaminatedIds.push(s.session_id);
}

console.log('\nSessions by project:');
for (const [name, count] of Object.entries(byProject).sort((a, b) => b - a)) {
  const marker = name === projectName ? ' (correct)' : ' ** CONTAMINATION **';
  console.log(`  ${name}: ${count}${marker}`);
}

console.log(`\nContaminated sessions: ${contaminatedIds.length} of ${samsSessionIds.length}`);

if (contaminatedIds.length === 0) {
  console.log('No contamination found.');
  process.exit(0);
}

// Count contaminated rows
let contaminatedRows = 0;
for (const sid of contaminatedIds) {
  const r = samsDb.query<{ c: number }, [string]>(
    'SELECT COUNT(*) as c FROM session_message_embeddings WHERE session_id = ?'
  ).get(sid);
  contaminatedRows += r!.c;
}

const totalRows = samsDb.query<{ c: number }, []>(
  'SELECT COUNT(*) as c FROM session_message_embeddings'
).get()!.c;

console.log(`Contaminated rows: ${contaminatedRows} of ${totalRows} total`);

// Also check FTS5 rows
let ftsTotalRows = 0;
let ftsContaminatedRows = 0;
try {
  ftsTotalRows = samsDb.query<{ c: number }, []>(
    'SELECT COUNT(*) as c FROM session_content_fts'
  ).get()!.c;
  for (const sid of contaminatedIds) {
    const r = samsDb.query<{ c: number }, [string]>(
      "SELECT COUNT(*) as c FROM session_content_fts WHERE session_id = ?"
    ).get(sid);
    ftsContaminatedRows += r!.c;
  }
  console.log(`FTS5 contaminated rows: ${ftsContaminatedRows} of ${ftsTotalRows} total`);
} catch {
  console.log('FTS5 table not accessible for counting.');
}

if (!doClean) {
  console.log('\nRun with --clean to remove contaminated rows.');
  samsDb.close();
  ocDb.close();
  process.exit(0);
}

// --- CLEANUP ---
console.log('\n--- CLEANING UP ---');

// sqlite-vec is per-connection: without it the probe below always fails and the contaminated
// sessions' vec_session_messages rows are silently left behind (CP-stm-080 Part C opener
// inventory). loadExtensions never throws; on failure the probe still reports false, as before.
loadExtensions(samsDb);

// Check if vec0 is available
let vecAvailable = false;
try {
  samsDb.query('SELECT COUNT(*) FROM vec_session_messages').get();
  vecAvailable = true;
} catch {
  vecAvailable = false;
}
console.log(`vec0 available: ${vecAvailable}`);

samsDb.exec('BEGIN IMMEDIATE');
try {
  let deletedEmbeddings = 0;
  let deletedFts = 0;
  let deletedVec = 0;

  for (const sessionId of contaminatedIds) {
    // Get rowids for FTS and vec cleanup
    const rowids = samsDb.query<{ id: number }, [string]>(
      'SELECT id FROM session_message_embeddings WHERE session_id = ?'
    ).all(sessionId);

    // Delete from vec0
    if (vecAvailable) {
      for (const row of rowids) {
        try {
          samsDb.query<void, [number]>(
            'DELETE FROM vec_session_messages WHERE rowid = ?'
          ).run(row.id);
          deletedVec++;
        } catch { /* vec row may not exist */ }
      }
    }

    // Delete from FTS5
    for (const row of rowids) {
      try {
        samsDb.query<void, [number]>(
          'DELETE FROM session_content_fts WHERE rowid = ?'
        ).run(row.id);
        deletedFts++;
      } catch { /* FTS row may not exist */ }
    }

    // Delete from session_message_embeddings
    samsDb.query<void, [string]>(
      'DELETE FROM session_message_embeddings WHERE session_id = ?'
    ).run(sessionId);
    deletedEmbeddings += rowids.length;
  }

  samsDb.exec('COMMIT');
  console.log(`Deleted: ${deletedEmbeddings} embeddings, ${deletedFts} FTS, ${deletedVec} vec rows`);
  console.log(`Cleaned ${contaminatedIds.length} contaminated sessions.`);
} catch (err) {
  samsDb.exec('ROLLBACK');
  console.error('Cleanup failed, rolled back:', err);
}

samsDb.close();
ocDb.close();
