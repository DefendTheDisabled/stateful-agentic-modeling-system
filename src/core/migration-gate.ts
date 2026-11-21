/**
 * The one gate every path that can migrate a SAMS database file passes, on the connection about to migrate it,
 * immediately before its first change (release item D, review round 3).
 *
 * Paths: activation (`initializePlugin`, before its index repair and migrations), the `_dev-registry` provisioning
 * (`registerDevRegistryPseudoProject`), a cross-project write's target (`openTargetDb`) and the operator CLI
 * (`scripts/apply-migrations.ts`). tests/static/migration-gate.test.ts holds every source caller of the runner to it.
 *
 * - A new database (no tables) is created freely: there is nothing to protect.
 * - A database with tables but no migration stamps is refused, before anything changes. Every database SAMS makes is
 *   stamped, and so is every backup it makes; this one was made or changed by something else, upgrading it could damage
 *   it, and a backup of it would be one the restore command refuses.
 * - A stamped database below this build's last migration is upgraded only with a receipt for this file and this step:
 *   the backup taken for it (`grantMigration`, from the pre-migration backup) must still be at its path with the size it
 *   was verified at, and the database must still carry the record that backup wrote into it, so a database replaced or
 *   restored at the path after the backup is refused rather than upgraded unprotected.
 * - Anything else (at this build's schema, or stamped by a newer or other SAMS) is left to admission and the runner's
 *   own stamp guards, which refuse before they change anything.
 *
 * Receipts are held for the process, across every SAMS module copy in it, until the migration they allow has run or
 * its activation has gone; outstanding ones are never pruned (lifecycle/premigration-backup.ts).
 */

import { Database } from 'bun:sqlite';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { SAMSError } from '../errors.js';
import { getMigrationManifest } from './migrations.js';
import { stampManifestProblem } from './stamp-check.js';

export interface MigrationStep { fromVersion: number; toVersion: number }

/** What running the migrations on this database would do. */
export type MigrationPlan = { kind: 'current' } | { kind: 'create' } | { kind: 'upgrade'; step: MigrationStep };

/** The backup that allows one migration of one file. */
export interface MigrationReceipt extends MigrationStep {
  dbPath: string;
  backupPath: string;
  sizeBytes: number;
}

/** The project_meta key the pre-migration backup records itself under, in the database it copied. */
export const PREMIGRATION_RECORD_KEY = 'last_premigration_backup';

interface ReceiptRealm { version: 1; receipts: Map<string, MigrationReceipt> }
const REALM = Symbol.for('dtd.sams.migration-receipts.v1');
function realm(): ReceiptRealm {
  const slot = globalThis as unknown as Record<symbol, ReceiptRealm | undefined>;
  const existing = slot[REALM];
  if (existing?.version === 1 && existing.receipts instanceof Map) return existing;
  const created: ReceiptRealm = { version: 1, receipts: new Map() };
  slot[REALM] = created;
  return created;
}

/** One spelling per file: resolved, one separator, case-folded on Windows. */
export function databaseKey(path: string): string {
  const normalized = resolve(path).replace(/[\\/]+/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Allow the migration a verified backup covers. Returns its release, which removes this receipt only. */
export function grantMigration(receipt: MigrationReceipt): () => void {
  const receipts = realm().receipts;
  const key = databaseKey(receipt.dbPath);
  const held = Object.freeze({ ...receipt });
  receipts.set(key, held);
  return () => { if (receipts.get(key) === held) receipts.delete(key); };
}

/** The backup files outstanding receipts name: the copies a migration not yet run relies on. */
export function outstandingBackups(): string[] {
  return [...realm().receipts.values()].map(receipt => receipt.backupPath);
}

function read<T>(db: Database, sql: string): T[] {
  const statement = db.prepare(sql);
  try { return statement.all() as T[]; } finally { statement.finalize(); }
}

export function unstampedDatabaseError(dbPath: string): SAMSError {
  return new SAMSError('UNSTAMPED_SAMS_DATABASE', `SAMS will not open ${dbPath}: it holds SAMS tables but no record of `
    + 'the SAMS version that made them (its migration stamps are missing). Every database SAMS makes carries that '
    + 'record, so this one was made or changed by something else, and upgrading it could damage it. Nothing was '
    + 'changed. Restore one of this project\'s backups with scripts/restore-backup.ts, or move the file (with any '
    + '-wal and -shm beside it) somewhere safe to start this project afresh.');
}

function notBackedUp(dbPath: string, step: MigrationStep, cause: string): SAMSError {
  return new SAMSError('MIGRATION_NOT_BACKED_UP', `SAMS did not upgrade ${dbPath} from schema ${step.fromVersion} to `
    + `${step.toVersion}: ${cause}. SAMS upgrades a database only after backing it up, and the database was not `
    + 'upgraded. Restart OpenCode: SAMS backs it up again, then upgrades it.');
}

/**
 * Read-only; finalizes its statements. Throws UNSTAMPED_SAMS_DATABASE for tables without stamps. A stamp table and
 * nothing else, still empty, is a creation that stopped before its first migration.
 */
export function migrationPlan(db: Database): MigrationPlan {
  const tables = read<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .map(row => row.name);
  const stamped = tables.includes('schema_migrations');
  const highest = stamped ? read<{ v: number | null }>(db, 'SELECT MAX(version) AS v FROM schema_migrations')[0]?.v ?? 0 : 0;
  if (highest === 0) {
    if (tables.every(name => name === 'schema_migrations')) return { kind: 'create' };
    throw unstampedDatabaseError(db.filename || '(this database)');
  }
  const tip = getMigrationManifest().at(-1)!.version;
  return highest < tip ? { kind: 'upgrade', step: { fromVersion: highest, toVersion: tip } } : { kind: 'current' };
}

/**
 * The plan for the database file at `path`, read on a short read-only connection (the host's look before it backs a
 * database up), or null when there is no file. Throws as `migrationPlan` does.
 */
export function storedMigrationPlan(path: string): MigrationPlan | null {
  try { statSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const db = new Database(path, { readonly: true });
  try { return migrationPlan(db); } finally { db.close(); }
}

/**
 * The gate. Call on the connection about to migrate `dbPath`, before anything on it changes. Throws
 * UNSTAMPED_SAMS_DATABASE or MIGRATION_NOT_BACKED_UP; returns the plan otherwise.
 */
export function assertMigrationAllowed(db: Database, dbPath: string): MigrationPlan {
  const plan = migrationPlan(db);
  if (plan.kind !== 'upgrade') return plan;
  // An in-memory database has no file for a backup to protect.
  if (!dbPath || dbPath === ':memory:') return plan;
  // Stamps this build does not recognize (another build's migration in a slot, a newer one, a skipped slot) are the
  // runner's and the index repair's own slot guards to refuse, by name and before they change anything; admission
  // refuses unknown stamps earlier, and no backup of such a database is approved (projectSchemaProblem). A skipped slot
  // below 18 is the one case those guards meet only after migrations 15-17: no public database can have one.
  if (stampManifestProblem(read<{ version: number; name: string }>(db, 'SELECT version, name FROM schema_migrations'))) return plan;
  const { step } = plan;
  const receipt = realm().receipts.get(databaseKey(dbPath));
  if (!receipt) throw notBackedUp(dbPath, step, 'it was not backed up for this upgrade (it may have been put there while SAMS was starting)');
  if (receipt.fromVersion !== step.fromVersion || receipt.toVersion !== step.toVersion) {
    throw notBackedUp(dbPath, step, `its backup is of schema ${receipt.fromVersion}, and it is now at schema ${step.fromVersion}`);
  }
  const hasMeta = read<{ n: number }>(db, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'project_meta'")[0]?.n;
  const value = hasMeta ? read<{ value: string }>(db, `SELECT value FROM project_meta WHERE key = '${PREMIGRATION_RECORD_KEY}'`)[0]?.value : undefined;
  let record: { path?: unknown; from_version?: unknown; to_version?: unknown } | null = null;
  try { record = value ? JSON.parse(value) : null; } catch { record = null; }
  if (record?.path !== receipt.backupPath || record.from_version !== step.fromVersion || record.to_version !== step.toVersion) {
    throw notBackedUp(dbPath, step, 'the database at this path is not the one that was backed up (it was replaced or restored after the backup)');
  }
  let size: number;
  try { size = statSync(receipt.backupPath).size; } catch {
    throw notBackedUp(dbPath, step, `its backup ${receipt.backupPath} is gone`);
  }
  if (size !== receipt.sizeBytes) throw notBackedUp(dbPath, step, `its backup ${receipt.backupPath} changed after it was verified`);
  return plan;
}
