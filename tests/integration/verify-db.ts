/**
 * Database Verification Script
 *
 * Opens .state/sams.db (readonly) at a specified project path and runs
 * diagnostic queries to verify database state. Useful for confirming
 * seed scripts worked and inspecting SAMS database health.
 *
 * Diagnostics:
 *   1. Entry count in state_entries
 *   2. Session count in sessions
 *   3. injection_log rows (count + last 5)
 *   4. project_meta contents (key/value pairs)
 *   5. Template installation status (sams.json at config path)
 *   6. Session indexing: session_message_embeddings + FTS5 + vec0 (real-time indexing signal)
 *   7. delegation_events (count + last-row shape)
 *
 * Usage:
 *   bun run tests/integration/verify-db.ts <project-path>
 *
 * Example:
 *   bun run tests/integration/verify-db.ts C:/ai-work/DTD/testing/sams-test-project
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { Database } from 'bun:sqlite';
import { loadExtensions } from '../../src/core/database.js';

// ─── CLI argument parsing ───────────────────────────────────

const projectPath = process.argv[2];
if (!projectPath) {
  console.error('Usage: bun run tests/integration/verify-db.ts <project-path>');
  process.exit(1);
}

const resolvedPath = resolve(projectPath);
const dbPath = join(resolvedPath, '.state', 'sams.db');

if (!existsSync(dbPath)) {
  console.error(`Error: Database not found at: ${dbPath}`);
  console.error('Run seed-canary.ts first to create the database.');
  process.exit(1);
}

// ─── Open database (readonly) ───────────────────────────────

const db = new Database(dbPath, { readonly: true });
db.exec('PRAGMA query_only = ON');
db.exec('PRAGMA busy_timeout = 5000');

console.log('╔══════════════════════════════════════════════════════════╗');
console.log('║            SAMS Database Verification Report            ║');
console.log('╚══════════════════════════════════════════════════════════╝');
console.log(`\nDatabase: ${dbPath}`);
console.log(`Opened:   readonly mode\n`);

// ─── 1. Entry count ─────────────────────────────────────────

console.log('─── 1. State Entries ─────────────────────────────────────');
try {
  const countRow = db.query<{ cnt: number }, []>(
    'SELECT COUNT(*) as cnt FROM state_entries'
  ).get();
  console.log(`  Total entries: ${countRow?.cnt ?? 0}`);

  // Breakdown by type
  const typeBreakdown = db.query<{ type: string; cnt: number }, []>(
    'SELECT type, COUNT(*) as cnt FROM state_entries GROUP BY type ORDER BY cnt DESC'
  ).all();
  if (typeBreakdown.length > 0) {
    console.log('  By type:');
    for (const row of typeBreakdown) {
      console.log(`    ${row.type}: ${row.cnt}`);
    }
  }

  // Breakdown by injection_priority
  const priorityBreakdown = db.query<{ injection_priority: string; cnt: number }, []>(
    'SELECT injection_priority, COUNT(*) as cnt FROM state_entries GROUP BY injection_priority ORDER BY cnt DESC'
  ).all();
  if (priorityBreakdown.length > 0) {
    console.log('  By injection_priority:');
    for (const row of priorityBreakdown) {
      console.log(`    ${row.injection_priority}: ${row.cnt}`);
    }
  }

  // Show canary entry if present
  const canary = db.query<{ id: number; entry_id: string; title: string; content: string }, []>(
    "SELECT id, entry_id, title, content FROM state_entries WHERE entry_id = 'test:canary-1'"
  ).get();
  if (canary) {
    console.log(`\n  ✓ CANARY ENTRY FOUND:`);
    console.log(`    id:       ${canary.id}`);
    console.log(`    entry_id: ${canary.entry_id}`);
    console.log(`    title:    ${canary.title}`);
    console.log(`    content:  "${canary.content.slice(0, 80)}..."`);
  } else {
    console.log(`\n  ✗ No canary entry found (entry_id = 'test:canary-1')`);
  }
} catch (err) {
  console.log(`  Error querying state_entries: ${err instanceof Error ? err.message : String(err)}`);
}

// ─── 2. Sessions ────────────────────────────────────────────

console.log('\n─── 2. Sessions ──────────────────────────────────────────');
try {
  const sessionCount = db.query<{ cnt: number }, []>(
    'SELECT COUNT(*) as cnt FROM sessions'
  ).get();
  console.log(`  Total sessions: ${sessionCount?.cnt ?? 0}`);

  const recentSessions = db.query<{ id: string; started_at: string; primary_agent: string | null; session_index: number | null }, []>(
    'SELECT id, started_at, primary_agent, session_index FROM sessions ORDER BY started_at DESC LIMIT 5'
  ).all();
  if (recentSessions.length > 0) {
    console.log('  Last 5 sessions:');
    for (const s of recentSessions) {
      console.log(`    [${s.session_index ?? '?'}] ${s.id.slice(0, 16)}... | ${s.started_at} | agent: ${s.primary_agent ?? 'unknown'}`);
    }
  }
} catch (err) {
  console.log(`  Error querying sessions: ${err instanceof Error ? err.message : String(err)}`);
}

// ─── 3. Injection Log ───────────────────────────────────────

console.log('\n─── 3. Injection Log ─────────────────────────────────────');
try {
  const injCount = db.query<{ cnt: number }, []>(
    'SELECT COUNT(*) as cnt FROM injection_log'
  ).get();
  console.log(`  Total injection_log rows: ${injCount?.cnt ?? 0}`);

  const lastInjections = db.query<{ id: number; session_id: string; state_entry_id: number; injection_type: string; injected_at: string }, []>(
    'SELECT id, session_id, state_entry_id, injection_type, injected_at FROM injection_log ORDER BY id DESC LIMIT 5'
  ).all();
  if (lastInjections.length > 0) {
    console.log('  Last 5 injection_log entries:');
    for (const row of lastInjections) {
      console.log(`    #${row.id} | session=${row.session_id.slice(0, 12)}... | entry=${row.state_entry_id} | type=${row.injection_type} | ${row.injected_at}`);
    }
  }
} catch (err) {
  console.log(`  Error querying injection_log: ${err instanceof Error ? err.message : String(err)}`);
}

// ─── 4. Project Meta ────────────────────────────────────────

console.log('\n─── 4. Project Meta ──────────────────────────────────────');
try {
  const metaRows = db.query<{ key: string; value: string; modified_at: string }, []>(
    'SELECT key, value, modified_at FROM project_meta ORDER BY key'
  ).all();
  if (metaRows.length > 0) {
    const keyWidth = Math.max(...metaRows.map(r => r.key.length), 3);
    for (const row of metaRows) {
      const valuePreview = row.value.length > 60 ? row.value.slice(0, 57) + '...' : row.value;
      console.log(`  ${row.key.padEnd(keyWidth)} = ${valuePreview}`);
    }
  } else {
    console.log('  No project_meta entries found');
  }
} catch (err) {
  console.log(`  Error querying project_meta: ${err instanceof Error ? err.message : String(err)}`);
}

// ─── 5. Template Installation Status ────────────────────────

console.log('\n─── 5. Template Installation Status ──────────────────────');
try {
  // Check sams.json at project path
  const samsJsonPath = join(resolvedPath, 'sams.json');
  const hasSamsJson = existsSync(samsJsonPath);
  console.log(`  sams.json at project root: ${hasSamsJson ? '✓ present' : '✗ not found'}`);

  // Check OpenCode config path for SAMS templates
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const samsAgentsDir = join(configHome, 'opencode', 'agents');
  const hasSamsAgents = existsSync(samsAgentsDir);
  console.log(`  SAMS agents dir (${samsAgentsDir}): ${hasSamsAgents ? '✓ present' : '✗ not found'}`);

  // Check .state directory
  const hasStateDir = existsSync(join(resolvedPath, '.state'));
  console.log(`  .state/ directory: ${hasStateDir ? '✓ present' : '✗ not found'}`);
} catch (err) {
  console.log(`  Error checking templates: ${err instanceof Error ? err.message : String(err)}`);
}

// ─── 6. Session Indexing (real-time indexing signal) ────────

console.log('\n─── 6. Session Indexing (real-time) ──────────────────────');
try {
  const embCount = db.query<{ cnt: number }, []>(
    'SELECT COUNT(*) as cnt FROM session_message_embeddings'
  ).get();
  console.log(`  session_message_embeddings: ${embCount?.cnt ?? 0} rows`);

  const statusBreakdown = db.query<{ embedding_status: string; cnt: number }, []>(
    'SELECT embedding_status, COUNT(*) as cnt FROM session_message_embeddings GROUP BY embedding_status ORDER BY cnt DESC'
  ).all();
  for (const row of statusBreakdown) {
    console.log(`    ${row.embedding_status}: ${row.cnt}`);
  }

  const lastEmb = db.query<{ id: number; session_id: string; message_index: number; role: string; embedding_status: string; created_at: string }, []>(
    'SELECT id, session_id, message_index, role, embedding_status, created_at FROM session_message_embeddings ORDER BY id DESC LIMIT 3'
  ).all();
  if (lastEmb.length > 0) {
    console.log('  Last 3 embedding rows:');
    for (const r of lastEmb) {
      console.log(`    #${r.id} | session=${r.session_id.slice(0, 12)}... | msg=${r.message_index} | ${r.role} | ${r.embedding_status} | ${r.created_at}`);
    }
  }
} catch (err) {
  console.log(`  Error querying session_message_embeddings: ${err instanceof Error ? err.message : String(err)}`);
}

// session_content_fts (FTS5 — built into SQLite, no extension required)
try {
  const ftsCount = db.query<{ cnt: number }, []>(
    'SELECT COUNT(*) as cnt FROM session_content_fts'
  ).get();
  console.log(`  session_content_fts (FTS5): ${ftsCount?.cnt ?? 0} rows`);
} catch (err) {
  console.log(`  Error querying session_content_fts: ${err instanceof Error ? err.message : String(err)}`);
}

// vec_session_messages (vec0 — requires sqlite-vec; rows lag until embeddings complete)
try {
  const { vecLoaded } = loadExtensions(db);
  if (vecLoaded) {
    const vecCount = db.query<{ cnt: number }, []>(
      'SELECT COUNT(*) as cnt FROM vec_session_messages'
    ).get();
    console.log(`  vec_session_messages (vec0): ${vecCount?.cnt ?? 0} rows`);
  } else {
    console.log('  vec_session_messages (vec0): sqlite-vec not loaded — skipped (session_message_embeddings + FTS5 are the authoritative indexing signals; vec rows lag until embeddings finish)');
  }
} catch (err) {
  console.log(`  vec_session_messages (vec0): unavailable (${err instanceof Error ? err.message : String(err)})`);
}

// ─── 7. Delegation Events (joint concern-② row shape) ───────

console.log('\n─── 7. Delegation Events ─────────────────────────────────');
try {
  const delCount = db.query<{ cnt: number }, []>(
    'SELECT COUNT(*) as cnt FROM delegation_events'
  ).get();
  console.log(`  Total delegation_events rows: ${delCount?.cnt ?? 0}`);

  const lastDel = db.query<{
    id: number; delegation_id: string; session_id: string; caller_agent_id: string;
    callee_agent_id: string | null; task_type: string | null; output_mode: string;
    used_persistent_session: number; outcome_status: string; created_at: string;
  }, []>(
    `SELECT id, delegation_id, session_id, caller_agent_id, callee_agent_id, task_type,
            output_mode, used_persistent_session, outcome_status, created_at
     FROM delegation_events ORDER BY id DESC LIMIT 3`
  ).all();
  if (lastDel.length > 0) {
    console.log('  Last 3 delegation_events (row shape):');
    for (const r of lastDel) {
      console.log(`    #${r.id} | delegation_id=${r.delegation_id}`);
      console.log(`         session=${r.session_id.slice(0, 16)}... | caller=${r.caller_agent_id} | callee=${r.callee_agent_id ?? 'null'}`);
      console.log(`         task_type=${r.task_type ?? 'null'} | output_mode=${r.output_mode} | persistent=${r.used_persistent_session} | outcome=${r.outcome_status} | ${r.created_at}`);
    }
  } else {
    console.log('  (no delegation_events rows — drive one Task delegation to populate)');
  }
} catch (err) {
  console.log(`  Error querying delegation_events: ${err instanceof Error ? err.message : String(err)}`);
}

// ─── Summary ────────────────────────────────────────────────

console.log('\n══════════════════════════════════════════════════════════');
console.log('Verification complete.');

// ─── Close ──────────────────────────────────────────────────

db.close();
