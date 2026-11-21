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
 * CP-stm-087 BD5 word-match-index actions (exactly one; never combined with migration; the database must have NO
 * pending migration relative to this source, and this source must compile the B2c family):
 *     --build-search-coverage [--max-rows N]   bounded drain, short batches, one short lock attempt each
 *     --verify-search-coverage                 read-only full oracle; READY only when nothing is pending
 *     --reinstall-search-coverage              explicit reinstall: hooks, stores, every row pending
 *     --disable-search-coverage | --reactivate-search-coverage   administrative intent only
 *     --uninstall-search-coverage              rollback cleanup: hooks before stores; intent kept
 * These actions apply no connection pragma, load no extension and run no migration.
 *
 * Exit codes: 0 = applied, clean noop, COMPLETE or READY; 1 = refused, failed, PARTIAL, DEFERRED, NOT_READY or MISMATCH.
 */

import { Database } from 'bun:sqlite';
import { statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  openExistingDatabase,
  applyConnectionPragmas,
  loadExtensions,
} from '../src/core/database.js';
import { runMigrations, getMigrationManifest } from '../src/core/migrations.js';
import { assertMigrationAllowed, grantMigration, migrationPlan, type MigrationPlan } from '../src/core/migration-gate.js';
import { performBackup } from '../src/lifecycle/backup.js';
import { premigrationBackupConfig, receiptFor } from '../src/lifecycle/premigration-backup.js';
import { runCoverageAction, type CoverageAction } from '../src/lifecycle/coverage-maintenance-job.js';
import { SEARCH_RANKING_FAMILY, SEARCH_COVERAGE_DEFAULT_MAX_ROWS } from '../src/constants.js';

// ─── Argument Parsing ───────────────────────────────────────

interface Args {
  database: string;
  expectedProjectId: string;
  expectedBeforeVersion: number;
  expectedProjectUuid: string | null;
  expectUuidAbsent: boolean;
  coverageAction: CoverageAction | null;
  maxRows: number;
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

  const actionFlags: Array<[string, CoverageAction]> = [['--build-search-coverage', 'build'], ['--verify-search-coverage', 'verify'],
    ['--reinstall-search-coverage', 'reinstall'], ['--disable-search-coverage', 'disable'], ['--reactivate-search-coverage', 'reactivate'],
    ['--uninstall-search-coverage', 'uninstall']];
  const chosen = actionFlags.filter(([flag]) => argv.includes(flag));
  if (chosen.length > 1) fail(`at most one word-match-index action may be given, got: ${chosen.map(([f]) => f).join(', ')}`);
  const rawMax = get('--max-rows');
  if (rawMax !== null && chosen[0]?.[1] !== 'build') fail('--max-rows applies only to --build-search-coverage.');
  const maxRows = rawMax === null ? SEARCH_COVERAGE_DEFAULT_MAX_ROWS : Number(rawMax);
  if (!/^\d+$/.test(rawMax ?? '1') || !Number.isSafeInteger(maxRows) || maxRows < 1) fail(`--max-rows must be a positive integer, got: ${rawMax}`);

  if (!/^\d+$/.test(rawBefore)) {
    fail(`--expected-before-version must be a non-negative integer, got: ${rawBefore}`);
  }

  return {
    database,
    expectedProjectId,
    expectedBeforeVersion: Number(rawBefore),
    expectedProjectUuid,
    expectUuidAbsent,
    coverageAction: chosen[0]?.[1] ?? null,
    maxRows,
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

  // CP-stm-087 BD5: a word-match-index action runs on THIS preflighted connection, before any extension load,
  // pragma or migration, and only on a database with no pending migration relative to this source.
  if (args.coverageAction !== null) {
    const manifest = getMigrationManifest();
    const terminal = manifest[manifest.length - 1]!.version;
    if (SEARCH_RANKING_FAMILY !== 'b2c') fail(`this source compiles the ${SEARCH_RANKING_FAMILY} ranking, which has no word-match index.`);
    if (args.expectedBeforeVersion !== terminal) {
      fail(`word-match-index actions require no pending migration: database is at ${args.expectedBeforeVersion}, this source ends at ${terminal}. Run the migration first.`);
    }
    const result = runCoverageAction(db, args.coverageAction, { maxRows: args.maxRows });
    (result.exitCode === 0 ? console.log : console.error)(`result: ${result.outcome}`);
    (result.exitCode === 0 ? console.log : console.error)(`  ${JSON.stringify(result.report)}`);
    closeDb();
    process.exit(result.exitCode);
  }

  // Step 4 — extension load, still before pragmas. An FTS-only schema with no
  // vec0-dependent objects proceeds without the extension.
  const needsVec0 = hasVec0Objects(db);
  const { vecLoaded } = loadExtensions(db);
  if (needsVec0 && !vecLoaded) {
    fail('schema contains vec0-dependent objects but the sqlite-vec extension failed to load.');
  }

  // Step 5 — only now may anything mutate.
  applyConnectionPragmas(db);

  // Step 6 — release item D: when a migration is due, back the database up first, in the shared format
  // (lifecycle/premigration-backup.ts; its only write to the database is the record of that file).
  // This process is the operator's, so the copy runs here. A failed backup migrates nothing. A database with
  // tables but no stamps is refused unchanged (the migration gate's plan, core/migration-gate.ts).
  let plan: MigrationPlan;
  try { plan = migrationPlan(db); } catch (err) { fail(err instanceof Error ? err.message : String(err)); }
  if (plan.kind === 'upgrade') {
    // A project database (<project>/.state/sams.db) uses its project's own backup folder, as SAMS does; any other
    // file uses a backups/ folder beside it (with the per-project subfolder resolveBackupDir adds there).
    const inProject = basename(dirname(target)) === '.state';
    const config = premigrationBackupConfig(inProject ? null : join(dirname(target), 'backups'));
    try {
      const backup = await performBackup(db, 0, config, dirname(dirname(target)), vecLoaded, true, { premigration: plan.step });
      if (!backup) throw new Error('the backup step returned no file');
      grantMigration(receiptFor({ dbPath: target, step: plan.step }, backup));
      console.log(`pre-migration backup: ${backup.path}`);
    } catch (err) {
      fail(`pre-migration backup failed; nothing was migrated: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // The gate every migrating path passes, immediately before the runner: the receipt above, for this file and step.
  try { assertMigrationAllowed(db, target); } catch (err) {
    fail(`nothing was migrated: ${err instanceof Error ? err.message : String(err)}`);
  }
  const result = runMigrations(db);

  // NOTE: PRAGMA foreign_keys returns a column literally named `foreign_keys`.
  const fkRow = db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get();
  const fkOn = (fkRow?.foreign_keys ?? 0) === 1;

  // Step 7 — report. A FAILURE still names the ordered versions that committed during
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
