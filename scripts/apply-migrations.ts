#!/usr/bin/env bun
/**
 * SAMS Offline Migration Entrypoint (CP-068 C-23)
 *
 * A THIN INTERNAL ADAPTER over the same core `runMigrations` the product already runs
 * automatically at project startup (`plugin/index.ts`) and on federation cross-project
 * writes (`core/federation.ts`). It exists because an EXISTING pseudo-project or dormant
 * database has no deterministic controlled migration trigger: the Dev Registry's
 * `initializeProjectDatabase` call is creation-only (F-14), so such a database would
 * otherwise be migrated only by a federation write, at an uncontrolled time.
 *
 * What it deliberately is NOT: it carries NO CP-specific schema or data logic, knows
 * nothing about roles or `session_agents`, and defines no public protocol, frozen result
 * schema, or stable error taxonomy. Automatic startup and federation migration behavior
 * is unchanged.
 *
 * The ordering below is the whole point: identity is bound BEFORE anything can mutate.
 * The read-only preflight runs on the SAME connection that will later migrate, so a
 * replaced or wrong file cannot slip between a check and the open.
 *
 * The immediate-predecessor rule lives in the cutover protocol, NOT here — this script
 * enforces exact equality against the value the operator supplies. Keeping that rule out
 * is what keeps this script generic.
 *
 * Usage:
 *   bun run scripts/apply-migrations.ts \
 *     --database <absolute path to sams.db> \
 *     --expected-project-id <id> \
 *     --expected-before-version <n> \
 *     ( --expected-project-uuid <uuid> | --expect-project-uuid-absent )
 *
 * Exit codes: 0 = applied or clean noop; 1 = refused or failed.
 */

import { Database } from 'bun:sqlite';
import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import {
  openExistingDatabase,
  applyConnectionPragmas,
  loadExtensions,
} from '../src/core/database.js';
import { runMigrations, getMigrationManifest } from '../src/core/migrations.js';

// ─── Argument Parsing ───────────────────────────────────────

interface Args {
  database: string;
  expectedProjectId: string;
  expectedBeforeVersion: number;
  expectedProjectUuid: string | null;
  expectUuidAbsent: boolean;
}

const USAGE =
  'Usage: bun run scripts/apply-migrations.ts --database <abs path> ' +
  '--expected-project-id <id> --expected-before-version <n> ' +
  '(--expected-project-uuid <uuid> | --expect-project-uuid-absent)';

/**
 * The open target connection, if any.
 *
 * `process.exit()` does not unwind the stack, so a trailing `finally { db.close() }` never
 * runs on a normal exit path. Rather than delete the claim that every branch closes, the
 * claim is made true: every exit path routes through `closeDb()` first. The `finally`
 * remains for genuine throws, where it does run.
 */
let openDb: { close(): void } | null = null;

function closeDb(): void {
  if (!openDb) return;
  try {
    openDb.close();
  } catch {
    /* already closed or never opened cleanly */
  }
  openDb = null;
}

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  closeDb();
  process.exit(1);
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    if (i === -1) return null;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) fail(`${flag} requires a value. ${USAGE}`);
    return v;
  };

  const database = get('--database');
  const expectedProjectId = get('--expected-project-id');
  const rawBefore = get('--expected-before-version');
  const expectedProjectUuid = get('--expected-project-uuid');
  const expectUuidAbsent = argv.includes('--expect-project-uuid-absent');

  if (!database) fail(`--database is required. ${USAGE}`);
  if (!expectedProjectId) fail(`--expected-project-id is required. ${USAGE}`);
  if (rawBefore === null) fail(`--expected-before-version is required. ${USAGE}`);

  // Exactly one of the two UUID expectations.
  if (expectedProjectUuid !== null && expectUuidAbsent) {
    fail(`--expected-project-uuid and --expect-project-uuid-absent are mutually exclusive. ${USAGE}`);
  }
  if (expectedProjectUuid === null && !expectUuidAbsent) {
    fail(`exactly one of --expected-project-uuid / --expect-project-uuid-absent is required. ${USAGE}`);
  }

  if (!/^\d+$/.test(rawBefore)) {
    fail(`--expected-before-version must be a non-negative integer, got: ${rawBefore}`);
  }

  return {
    database,
    expectedProjectId,
    expectedBeforeVersion: Number(rawBefore),
    expectedProjectUuid,
    expectUuidAbsent,
  };
}

// ─── Step 1: Canonicalize and require an existing regular file ──

function resolveTarget(raw: string): string {
  if (!isAbsolute(raw)) fail(`--database must be an absolute path, got: ${raw}`);
  const canonical = resolve(raw);
  let st;
  try {
    st = statSync(canonical);
  } catch {
    fail(`--database does not exist: ${canonical}`);
  }
  if (!st.isFile()) fail(`--database is not a regular file: ${canonical}`);
  return canonical;
}

// ─── Step 3: Same-connection read-only preflight ────────────

function objectExists(db: Database, name: string): boolean {
  const row = db
    .query<{ n: number }, [string]>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(name);
  return (row?.n ?? 0) > 0;
}

function readMeta(db: Database, key: string): string | null {
  const row = db
    .query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?')
    .get(key);
  return row?.value ?? null;
}

/**
 * Verify the stamped migrations form a coherent contiguous prefix of the source
 * manifest: matching versions AND names, in order, no gaps, none newer than source.
 */
function preflight(db: Database, args: Args): void {
  if (!objectExists(db, 'project_meta')) fail('preflight: project_meta table is absent.');
  if (!objectExists(db, 'schema_migrations')) fail('preflight: schema_migrations table is absent.');

  const actualId = readMeta(db, 'project_id');
  if (actualId !== args.expectedProjectId) {
    fail(
      `preflight: project_id mismatch — expected ${JSON.stringify(args.expectedProjectId)}, ` +
        `found ${actualId === null ? '<absent>' : JSON.stringify(actualId)}.`,
    );
  }

  const actualUuid = readMeta(db, 'project_uuid');
  if (args.expectUuidAbsent) {
    if (actualUuid !== null) {
      fail(`preflight: expected project_uuid absent, found ${JSON.stringify(actualUuid)}.`);
    }
  } else if (actualUuid !== args.expectedProjectUuid) {
    fail(
      `preflight: project_uuid mismatch — expected ${JSON.stringify(args.expectedProjectUuid)}, ` +
        `found ${actualUuid === null ? '<absent>' : JSON.stringify(actualUuid)}.`,
    );
  }

  const stamped = db
    .query<{ version: number; name: string }, []>(
      'SELECT version, name FROM schema_migrations ORDER BY version ASC',
    )
    .all();
  const manifest = getMigrationManifest();

  if (stamped.length > manifest.length) {
    fail(
      `preflight: database carries ${stamped.length} stamps but source manifest has ` +
        `${manifest.length} — database is newer than this source.`,
    );
  }
  for (let i = 0; i < stamped.length; i++) {
    const s = stamped[i]!;
    const m = manifest[i]!;
    if (s.version !== m.version || s.name !== m.name) {
      fail(
        `preflight: stamp prefix diverges at position ${i} — database has ` +
          `(v${s.version}, ${JSON.stringify(s.name)}), source has ` +
          `(v${m.version}, ${JSON.stringify(m.name)}).`,
      );
    }
  }

  const observed = stamped.length === 0 ? 0 : stamped[stamped.length - 1]!.version;
  if (observed !== args.expectedBeforeVersion) {
    fail(
      `preflight: expected-before-version mismatch — operator supplied ` +
        `${args.expectedBeforeVersion}, database is at ${observed}.`,
    );
  }
}

// ─── Step 4: Extensions, still before any pragma ────────────

/** True when the schema carries an object that depends on the vec0 extension. */
function hasVec0Objects(db: Database): boolean {
  const row = db
    .query<{ n: number }, []>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE sql IS NOT NULL AND sql LIKE '%vec0%'",
    )
    .get();
  return (row?.n ?? 0) > 0;
}

// ─── Main ───────────────────────────────────────────────────

const args = parseArgs(process.argv.slice(2));
const target = resolveTarget(args.database);

// Step 2: open the EXISTING database. No pragmas yet.
let db: Database;
try {
  db = openExistingDatabase(target);
} catch (err) {
  fail(`could not open ${target}: ${err instanceof Error ? err.message : String(err)}`);
}
openDb = db;

try {
  // Step 3 — any mismatch exits before extensions, before any write-affecting pragma,
  // and before migration. Nothing has been mutated at this point.
  preflight(db, args);

  // Step 4 — extension load, still before pragmas. An FTS-only schema with no
  // vec0-dependent objects proceeds without the extension.
  const needsVec0 = hasVec0Objects(db);
  const { vecLoaded } = loadExtensions(db);
  if (needsVec0 && !vecLoaded) {
    fail('schema contains vec0-dependent objects but the sqlite-vec extension failed to load.');
  }

  // Step 5 — only now may anything mutate.
  applyConnectionPragmas(db);
  const result = runMigrations(db);

  // NOTE: PRAGMA foreign_keys returns a column literally named `foreign_keys`.
  const fkRow = db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get();
  const fkOn = (fkRow?.foreign_keys ?? 0) === 1;

  // Step 6 — report. A FAILURE still names the ordered versions that committed during
  // this invocation and the DB-derived current version, because runMigrations commits
  // one transaction per migration and a multi-version catch-up can commit a prefix
  // before a later migration fails.
  if (!result.success) {
    console.error(`result: fail`);
    console.error(`  committed this invocation: [${result.applied.join(', ')}]`);
    console.error(`  current version (from database): ${result.current_version}`);
    console.error(`  error: ${result.error ?? '<none reported>'}`);
    closeDb();
    process.exit(1);
  }

  if (!fkOn) {
    console.error('result: fail');
    console.error(`  committed this invocation: [${result.applied.join(', ')}]`);
    console.error(`  current version (from database): ${result.current_version}`);
    console.error('  error: PRAGMA foreign_keys did not read back as 1 after migration.');
    closeDb();
    process.exit(1);
  }

  if (result.applied.length === 0) {
    console.log('result: noop');
    console.log(`  current version (from database): ${result.current_version}`);
  } else {
    console.log('result: applied');
    console.log(`  applied (ordered): [${result.applied.join(', ')}]`);
    console.log(`  current version (from database): ${result.current_version}`);
  }
  closeDb();
  process.exit(0);
} finally {
  // Reached only on a genuine throw: process.exit() does not unwind the stack, so every
  // normal exit path - success, refusal, and failure alike - closes via closeDb() before
  // exiting. This is the exception path.
  closeDb();
}
