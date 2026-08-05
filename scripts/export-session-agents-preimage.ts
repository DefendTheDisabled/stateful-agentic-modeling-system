#!/usr/bin/env bun
/**
 * SAMS `session_agents` Logical Preimage Exporter (CP-068 C-24)
 *
 * Recovery substrate AND independent poststate ground truth for the CP-068 role
 * migration. It opens the source database READ-ONLY, writes ONLY new files, and holds
 * NO authority over the migration — nothing here gates, triggers, or authorizes it.
 *
 * Why a logical table preimage rather than a whole-database copy: the migration's blast
 * radius is one table plus four dependent objects, and two residual failures each have a
 * decision-changing result —
 *   1. the in-transaction guards are the code under test, so they cannot be their own
 *      ground truth; this artifact is computed OUTSIDE the migration, before it runs, and
 *      the cutover postcheck compares the committed table against it directly;
 *   2. a defect found after commit that forward repair cannot resolve needs the exact
 *      prior table and object state, including the OLD DDL.
 *
 * DESTINATION GUARD — assessment prose (task_description, notes, paths) must never reach
 * Git or SAMS publication. The exporter REFUSES: any `Artifacts_Agents` path; any
 * destination containing tracked files (including a tracked `.state`, which is the Dev
 * Registry case); and any in-worktree destination that is not Git-ignored. It ACCEPTS a
 * Git-ignored `.state/...` and an operator-selected directory outside any Git worktree.
 *
 * Access must be no broader than the source database's own existing access boundary, and
 * the destination must stay outside Git and outside SAMS indexing/publication. Where a
 * project-local `.state` is used that is application-state privacy — NOT a claimed OS
 * user-only ACL; no per-user permission property is asserted here.
 *
 * WRITE PROTOCOL — write to a unique `.partial`, close it, REOPEN AND PARSE it, validate
 * it against the live database, and only then atomically rename to the final `.json`. A
 * validation failure permanently invalidates that run artifact: it is never repaired in
 * place, and a new run ID must be allocated. No migration step consumes path existence
 * alone. No detached hash is written — the artifact never crosses a transfer or storage
 * boundary, and reopen-and-validate already separates a complete artifact from a
 * truncated one. Add one only if a transfer boundary is introduced, and record why.
 *
 * Retain artifacts only until the cutover postcheck and G-08 are accepted and the
 * operator confirms no recovery hold; then remove them normally and record the deletion.
 * No secure-erasure property is claimed.
 *
 * Usage:
 *   bun run scripts/export-session-agents-preimage.ts \
 *     --database <absolute path to sams.db> \
 *     --destination <absolute directory> \
 *     [--run-id <id>]
 *
 * Exit codes: 0 = artifact written and validated; 1 = refused or failed.
 */

import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const FORMAT_VERSION = 1;

/**
 * The migration's blast radius beyond the table itself: one dependent view plus three
 * indexes. Index NAMES are deliberately not hard-coded — they are discovered from the
 * live schema, so this exporter records what actually exists rather than what a stale
 * constant expects, and a later CP adding an index cannot silently produce a
 * null-valued artifact entry. The expected COUNT is still asserted, so a deviation from
 * the proven blast radius is visible in the artifact.
 */
const EXPECTED_VIEW = 'agent_task_affinity';
const EXPECTED_INDEX_COUNT = 3;

/** Every index actually defined on session_agents, keyed by name, with its exact SQL. */
function discoverIndexes(db: Database): Record<string, string> {
  const rows = db
    .query<{ name: string; sql: string | null }, []>(
      `SELECT name, sql FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'session_agents' AND sql IS NOT NULL
        ORDER BY name`,
    )
    .all();
  const out: Record<string, string> = {};
  for (const r of rows) out[r.name] = r.sql!;
  return out;
}

interface Args {
  database: string;
  destination: string;
  runId: string;
}

const USAGE =
  'Usage: bun run scripts/export-session-agents-preimage.ts --database <abs path> ' +
  '--destination <abs dir> [--run-id <id>]';

/**
 * The open source connection, if any.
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
    /* already closed */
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
  const destination = get('--destination');
  const runId = get('--run-id') ?? new Date().toISOString().replace(/[:.]/g, '-');

  if (!database) fail(`--database is required. ${USAGE}`);
  if (!destination) fail(`--destination is required. ${USAGE}`);
  if (!isAbsolute(database)) fail(`--database must be absolute, got: ${database}`);
  if (!isAbsolute(destination)) fail(`--destination must be absolute, got: ${destination}`);
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) fail(`--run-id must be filename-safe, got: ${runId}`);

  return { database: resolve(database), destination: resolve(destination), runId };
}

// ─── Destination guard ──────────────────────────────────────

interface GitResult {
  /** False when git could not be run at all — a missing binary, or a signalled process. */
  spawned: boolean;
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Run git, keeping "git ran and answered" distinguishable from "git could not be run".
 *
 * The previous form collapsed both into `status: r.status ?? 1`, which made the
 * destination guard fail OPEN: an un-invokable git looked exactly like "outside any Git
 * worktree", the one branch that ACCEPTS. A guard that cannot evaluate its condition must
 * refuse, so the caller needs to see the difference.
 */
/**
 * Environment variables that redirect Git's repository discovery or index.
 *
 * Each of these can make git *truthfully* answer about something other than the path we
 * asked about: `GIT_DIR`/`GIT_WORK_TREE`/`GIT_COMMON_DIR` point discovery elsewhere,
 * `GIT_CEILING_DIRECTORIES` stops the upward walk early, and `GIT_INDEX_FILE` substitutes
 * a different index — which now matters directly, because the tracked-file test below asks
 * the index. With any of them set, `rev-parse` can report "not a git repository" for a path
 * that IS inside a worktree, satisfying the positive-proof test and reaching ACCEPT.
 *
 * This is not hypothetical: `GIT_DIR` is exported inside every Git hook, so anything
 * invoked from a hook context inherits it. The guard must ask git about the filesystem,
 * not about an inherited redirection — and clearing them here removes an operational
 * precondition ("always run from a clean shell") that would otherwise have to hold at
 * cutover time.
 */
const GIT_REDIRECTING_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
] as const;

function git(args: string[], cwd: string): GitResult {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_REDIRECTING_ENV) delete env[key];
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  if (r.error || r.status === null) {
    const reason = r.error
      ? ((r.error as NodeJS.ErrnoException).message ?? String(r.error))
      : 'git terminated by signal without an exit code';
    return { spawned: false, status: -1, stdout: '', stderr: reason };
  }
  return {
    spawned: true,
    status: r.status,
    stdout: (r.stdout ?? '').trim(),
    stderr: (r.stderr ?? '').trim(),
  };
}

/**
 * Refuse any destination that could put assessment prose into Git.
 *
 * Returns a short description of why the destination was accepted, for the run log.
 */
function assertDestinationAllowed(destination: string): string {
  const canonical = resolve(destination);

  // 1. Artifacts_Agents is refused outright, tracked or not.
  const parts = canonical.split(sep);
  if (parts.some(p => p === 'Artifacts_Agents')) {
    fail(
      `destination is inside Artifacts_Agents, which is Git-trackable and SAMS-published: ${canonical}`,
    );
  }

  // Guard against a destination whose nearest existing ancestor we can probe.
  let probe = canonical;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);

  // 2. Is the destination inside a Git worktree at all?
  //    Require POSITIVE proof whichever way we conclude: either git reports a real
  //    worktree root, or git explicitly states this is not a repository. Everything else
  //    — a failed spawn, "detected dubious ownership" (exit 128 with empty stdout, which
  //    is routine on Windows when repo ownership differs from the invoking user), any
  //    unrecognised error — means the guard cannot evaluate its condition. An unevaluable
  //    guard REFUSES; it must never fall through to the one branch that accepts.
  const top = git(['rev-parse', '--show-toplevel'], probe);
  if (!top.spawned) {
    fail(
      `cannot evaluate the destination guard: git could not be invoked (${top.stderr}). ` +
        `Refusing rather than assuming ${canonical} is outside Git.`,
    );
  }
  const insideWorktree = top.status === 0 && top.stdout !== '';
  if (!insideWorktree) {
    if (!/not a git repository/i.test(top.stderr)) {
      fail(
        `cannot evaluate the destination guard: git exited ${top.status} without confirming ` +
          `that ${canonical} is outside a repository (stderr: ${top.stderr || '<empty>'}). ` +
          `Refusing rather than assuming.`,
      );
    }
    // Positive proof: git ran and reported this path is not in a repository.
    return 'outside any Git worktree';
  }

  // 3. Inside a worktree: refuse if the FIRST PATH COMPONENT below the worktree root
  //    contains tracked files.
  //
  //    This asks the INDEX, not the filesystem, and tracked-ness lives in the index. Two
  //    earlier formulations were both wrong for the same underlying reason. Testing
  //    `canonical` was inert: it is a leaf created later at export time, so its subtree is
  //    empty by construction. Testing the nearest *existing* ancestor was depth- and
  //    existence-dependent: with a deep chain already present the probe lands BELOW the
  //    tracked file and returns empty, and a path tracked in the index but deleted from
  //    disk (routine under sparse-checkout) makes the walk climb past it entirely. Both
  //    reached ACCEPT against a repository that really does track files there.
  //
  //    Anchoring on the first component is independent of both: for `<repo>/.state/...`
  //    it always asks about `<repo>/.state`, however much of the chain exists. It also
  //    removes the previous "only when the probe is below the root" special case, because
  //    the first component is never the root itself unless the destination IS the root —
  //    which is correctly refused, a repository root being definitionally full of tracked
  //    files.
  //
  //    `relative()` is deliberate rather than a string comparison: git's `rev-parse`
  //    output can carry a lower-case drive letter on Windows, where `startsWith` against
  //    an upper-case `resolve()` result returns false. Node's win32 `relative` compares
  //    the drive case-insensitively; verified directly before adopting this.
  const worktreeRoot = resolve(top.stdout);
  const rel = relative(worktreeRoot, canonical);
  if (rel.startsWith('..')) {
    fail(
      `cannot evaluate the destination guard: ${canonical} did not resolve beneath the ` +
        `worktree root ${worktreeRoot} that git reported. Refusing rather than assuming.`,
    );
  }
  const firstComponent = rel === '' ? '' : rel.split(sep)[0];
  const indexProbe = firstComponent ? join(worktreeRoot, firstComponent) : worktreeRoot;
  const tracked = git(['ls-files', '--', indexProbe], worktreeRoot);
  if (!tracked.spawned) {
    fail(
      `cannot evaluate the destination guard: git ls-files could not be invoked ` +
        `(${tracked.stderr}). Refusing.`,
    );
  }
  if (tracked.status === 0 && tracked.stdout !== '') {
    const first = tracked.stdout.split('\n')[0];
    fail(
      `destination lies under ${indexProbe}, which contains tracked files ` +
        `(e.g. ${first}): ${canonical}. Use a directory outside any Git worktree.`,
    );
  }

  // 4. Inside a worktree: the destination MUST be Git-ignored.
  const ignored = git(['check-ignore', '-q', '--', canonical], probe);
  if (!ignored.spawned) {
    fail(
      `cannot evaluate the destination guard: git check-ignore could not be invoked ` +
        `(${ignored.stderr}). Refusing.`,
    );
  }
  if (ignored.status !== 0) {
    fail(
      `destination is inside Git worktree ${top.stdout} and is NOT ignored: ${canonical}. ` +
        `Use a Git-ignored .state path or a directory outside any Git worktree.`,
    );
  }

  return `Git-ignored path inside worktree ${top.stdout}`;
}

// ─── Source reads (read-only) ───────────────────────────────

interface SessionAgentRow {
  id: number;
  session_id: string;
  agent_id: string;
  agent_role: string | null;
  task_type: string | null;
  task_description: string | null;
  quality_rating: string | null;
  notes: string | null;
  created_at: string;
}

function objectSql(db: Database, type: string, name: string): string | null {
  const row = db
    .query<{ sql: string | null }, [string, string]>(
      'SELECT sql FROM sqlite_master WHERE type = ? AND name = ?',
    )
    .get(type, name);
  return row?.sql ?? null;
}

function readMeta(db: Database, key: string): string | null {
  const row = db
    .query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?')
    .get(key);
  return row?.value ?? null;
}

/**
 * Independent topology survey. Deliberately NOT shared with the migration's classifier:
 * the guards under test cannot supply their own ground truth.
 */
function surveyTopology(db: Database): {
  unexpected_objects: string[];
  inbound_foreign_keys: string[];
  index_count: number;
  expected_index_count: number;
  view_present: boolean;
  clean: boolean;
} {
  const unexpected: string[] = [];
  const indexNames = Object.keys(discoverIndexes(db));

  const related = db
    .query<{ type: string; name: string; sql: string | null }, []>(
      `SELECT type, name, sql FROM sqlite_master
        WHERE tbl_name = 'session_agents' OR (sql IS NOT NULL AND sql LIKE '%session_agents%')`,
    )
    .all();

  for (const o of related) {
    if (o.type === 'table' && o.name === 'session_agents') continue;
    if (o.type === 'view' && o.name === EXPECTED_VIEW) continue;
    if (o.type === 'index' && indexNames.includes(o.name)) continue;
    unexpected.push(`${o.type}:${o.name}`);
  }

  // Inbound foreign keys from ANY table.
  const inbound: string[] = [];
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all();
  for (const t of tables) {
    const fks = db.query<{ table: string }, []>(`PRAGMA foreign_key_list("${t.name}")`).all();
    for (const fk of fks) {
      if (fk.table === 'session_agents') inbound.push(t.name);
    }
  }

  const viewPresent = objectSql(db, 'view', EXPECTED_VIEW) !== null;
  return {
    unexpected_objects: unexpected,
    inbound_foreign_keys: inbound,
    index_count: indexNames.length,
    expected_index_count: EXPECTED_INDEX_COUNT,
    view_present: viewPresent,
    clean:
      unexpected.length === 0 &&
      inbound.length === 0 &&
      indexNames.length === EXPECTED_INDEX_COUNT &&
      viewPresent,
  };
}

function buildArtifact(db: Database, dbPath: string, runId: string): Record<string, unknown> {
  const samsRoot = resolve(import.meta.dir, '..');
  const rev = git(['rev-parse', 'HEAD'], samsRoot);

  const stamped = db
    .query<{ version: number; name: string }, []>(
      'SELECT version, name FROM schema_migrations ORDER BY version ASC',
    )
    .all();

  const rows = db
    .query<SessionAgentRow, []>(
      `SELECT id, session_id, agent_id, agent_role, task_type,
              task_description, quality_rating, notes, created_at
         FROM session_agents ORDER BY id ASC`,
    )
    .all();

  const roleCountsBinary = db
    .query<{ agent_role: string | null; n: number }, []>(
      `SELECT agent_role, COUNT(*) AS n FROM session_agents
        WHERE agent_role IS NOT NULL GROUP BY agent_role COLLATE BINARY ORDER BY agent_role`,
    )
    .all();

  const roleCountsNocase = db
    .query<{ agent_role: string | null; n: number }, []>(
      `SELECT LOWER(agent_role) AS agent_role, COUNT(*) AS n FROM session_agents
        WHERE agent_role IS NOT NULL GROUP BY LOWER(agent_role) ORDER BY 1`,
    )
    .all();

  const nullRoleCount =
    db
      .query<{ n: number }, []>(
        'SELECT COUNT(*) AS n FROM session_agents WHERE agent_role IS NULL',
      )
      .get()?.n ?? 0;

  const indexes = discoverIndexes(db);

  return {
    format_version: FORMAT_VERSION,
    run_id: runId,
    generator: {
      script: 'scripts/export-session-agents-preimage.ts',
      cp: 'CP-068',
      source_revision: rev.status === 0 ? rev.stdout : '<unavailable>',
      created_at: new Date().toISOString(),
    },
    source: {
      canonical_path: dbPath,
      project_id: readMeta(db, 'project_id'),
      // UUID is recorded value-or-absence; null means genuinely absent.
      project_uuid: readMeta(db, 'project_uuid'),
      project_uuid_present: readMeta(db, 'project_uuid') !== null,
    },
    schema: {
      version: stamped.length === 0 ? 0 : stamped[stamped.length - 1]!.version,
      stamped_prefix: stamped,
      session_agents_ddl: objectSql(db, 'table', 'session_agents'),
      view: { name: EXPECTED_VIEW, sql: objectSql(db, 'view', EXPECTED_VIEW) },
      indexes,
    },
    field_semantics: {
      note: 'JSON null means SQL NULL. All values are TEXT except id (INTEGER).',
      types: {
        id: 'INTEGER NOT NULL',
        session_id: 'TEXT NOT NULL',
        agent_id: 'TEXT NOT NULL',
        agent_role: 'TEXT NULL',
        task_type: 'TEXT NULL',
        task_description: 'TEXT NULL',
        quality_rating: 'TEXT NULL',
        notes: 'TEXT NULL',
        created_at: 'TEXT NOT NULL',
      },
    },
    counts: {
      total_rows: rows.length,
      null_role_rows: nullRoleCount,
      role_counts_binary: roleCountsBinary,
      role_counts_nocase: roleCountsNocase,
    },
    topology: surveyTopology(db),
    rows,
  };
}

// ─── Validation of the written artifact, against the LIVE database ──

function validateArtifact(parsed: any, db: Database, dbPath: string): string[] {
  const problems: string[] = [];

  if (parsed?.format_version !== FORMAT_VERSION) problems.push('format_version mismatch');
  if (parsed?.source?.canonical_path !== dbPath) problems.push('canonical_path mismatch');
  if (parsed?.source?.project_id !== readMeta(db, 'project_id')) problems.push('project_id mismatch');
  if ((parsed?.source?.project_uuid ?? null) !== readMeta(db, 'project_uuid')) {
    problems.push('project_uuid mismatch');
  }

  const stamped = db
    .query<{ version: number; name: string }, []>(
      'SELECT version, name FROM schema_migrations ORDER BY version ASC',
    )
    .all();
  const pfx = parsed?.schema?.stamped_prefix;
  if (!Array.isArray(pfx) || pfx.length !== stamped.length) {
    problems.push('stamped_prefix length mismatch');
  } else {
    for (let i = 0; i < stamped.length; i++) {
      if (pfx[i]?.version !== stamped[i]!.version || pfx[i]?.name !== stamped[i]!.name) {
        problems.push(`stamped_prefix diverges at ${i}`);
        break;
      }
    }
  }

  if (parsed?.schema?.session_agents_ddl !== objectSql(db, 'table', 'session_agents')) {
    problems.push('session_agents DDL mismatch');
  }
  if (parsed?.schema?.view?.sql !== objectSql(db, 'view', EXPECTED_VIEW)) {
    problems.push('view DDL mismatch');
  }
  const liveIndexes = discoverIndexes(db);
  const artifactIndexes = (parsed?.schema?.indexes ?? {}) as Record<string, string>;
  const liveNames = Object.keys(liveIndexes);
  if (Object.keys(artifactIndexes).length !== liveNames.length) {
    problems.push('index set size mismatch');
  }
  for (const name of liveNames) {
    if (artifactIndexes[name] !== liveIndexes[name]) {
      problems.push(`index DDL mismatch: ${name}`);
    }
  }

  const live = db
    .query<SessionAgentRow, []>(
      `SELECT id, session_id, agent_id, agent_role, task_type,
              task_description, quality_rating, notes, created_at
         FROM session_agents ORDER BY id ASC`,
    )
    .all();
  const rows = parsed?.rows;
  if (!Array.isArray(rows) || rows.length !== live.length) {
    problems.push('row count mismatch');
  } else {
    const cols: (keyof SessionAgentRow)[] = [
      'id', 'session_id', 'agent_id', 'agent_role', 'task_type',
      'task_description', 'quality_rating', 'notes', 'created_at',
    ];
    // Count only problems this loop finds, so an earlier unrelated mismatch cannot
    // silently skip row-level validation.
    const before = problems.length;
    for (let i = 0; i < live.length && problems.length === before; i++) {
      for (const c of cols) {
        if ((rows[i]?.[c] ?? null) !== (live[i]![c] ?? null)) {
          problems.push(`row ${live[i]!.id} field ${c} mismatch`);
          break;
        }
      }
    }
  }

  if (parsed?.counts?.total_rows !== live.length) problems.push('total_rows mismatch');
  const nullRole = live.filter(r => r.agent_role === null).length;
  if (parsed?.counts?.null_role_rows !== nullRole) problems.push('null_role_rows mismatch');

  const topo = surveyTopology(db);
  if (parsed?.topology?.clean !== topo.clean) problems.push('topology.clean mismatch');
  if ((parsed?.topology?.unexpected_objects ?? []).length !== topo.unexpected_objects.length) {
    problems.push('topology.unexpected_objects mismatch');
  }
  if ((parsed?.topology?.inbound_foreign_keys ?? []).length !== topo.inbound_foreign_keys.length) {
    problems.push('topology.inbound_foreign_keys mismatch');
  }

  return problems;
}

// ─── Main ───────────────────────────────────────────────────

const args = parseArgs(process.argv.slice(2));

let st;
try {
  st = statSync(args.database);
} catch {
  fail(`--database does not exist: ${args.database}`);
}
if (!st.isFile()) fail(`--database is not a regular file: ${args.database}`);

const acceptedBecause = assertDestinationAllowed(args.destination);

// Read-only: this script never mutates the source.
const db = new Database(args.database, { readonly: true });
openDb = db;

try {
  const artifact = buildArtifact(db, args.database, args.runId);

  mkdirSync(args.destination, { recursive: true });
  const finalPath = join(args.destination, `session-agents-preimage.${args.runId}.json`);
  const partialPath = `${finalPath}.partial`;

  if (existsSync(finalPath)) {
    fail(`refusing to overwrite an existing artifact: ${finalPath}`);
  }

  // Write to .partial, then close.
  writeFileSync(partialPath, JSON.stringify(artifact, null, 2), { encoding: 'utf8', flag: 'wx' });

  // Reopen and parse — a truncated or partial write cannot survive this.
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(partialPath, 'utf8'));
  } catch (err) {
    unlinkSync(partialPath);
    fail(
      `artifact failed to reparse; run ${args.runId} is permanently invalidated, ` +
        `allocate a new run id: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const problems = validateArtifact(parsed, db, args.database);
  if (problems.length > 0) {
    unlinkSync(partialPath);
    console.error(`FAIL: artifact validation failed — run ${args.runId} is permanently invalidated.`);
    for (const p of problems) console.error(`  - ${p}`);
    console.error('  Allocate a NEW run id; this artifact is never repaired in place.');
    closeDb();
    process.exit(1);
  }

  // Only now: atomic rename.
  renameSync(partialPath, finalPath);

  const a = artifact as any;
  console.log('result: exported');
  console.log(`  artifact: ${finalPath}`);
  console.log(`  destination accepted: ${acceptedBecause}`);
  console.log(`  project_id: ${a.source.project_id}`);
  console.log(`  schema version: ${a.schema.version}`);
  console.log(`  rows: ${a.counts.total_rows} (null role: ${a.counts.null_role_rows})`);
  console.log(`  topology clean: ${a.topology.clean}`);
  closeDb();
  process.exit(0);
} finally {
  // Reached only on a genuine throw: process.exit() does not unwind the stack, so every
  // normal exit path closes via closeDb() before exiting. This is the exception path.
  closeDb();
}
