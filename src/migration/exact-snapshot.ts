/**
 * CP-060 exact database snapshots.
 *
 * This module is deliberately isolated from SAMS startup, schema migration,
 * normal backup rotation, and database registration. It opens only existing
 * regular files, performs a full unsanitized VACUUM INTO, and verifies the
 * closed snapshot before publishing it with a same-directory atomic rename.
 */

import { Database } from 'bun:sqlite';
import type { SQLQueryBindings } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { getLoadablePath } from 'sqlite-vec';
import { assertPostV10SchemaInvariants } from '../core/migrations.js';
import { verifySchema } from '../core/schema.js';

export type ExactSnapshotDatabaseKind = 'project' | 'federation';

export const DEFAULT_EXACT_SNAPSHOT_BUSY_TIMEOUT_MS = 5_000;
export const DEFAULT_EXACT_SNAPSHOT_MIN_PROJECT_SCHEMA_VERSION = 10;
export const DEFAULT_IDENTITY_SOURCE = 'principal-partner';

const FEDERATION_REQUIRED_TABLES = [
  'projects',
  'project_groups',
  'project_group_members',
  'registry_entries',
  'registry_project_associations',
  'registry_cross_refs',
  'cross_project_notifications',
  'path_history',
  'user_preferences',
  'schema_migrations',
] as const;

const FEDERATION_REQUIRED_INDEXES = [
  'idx_projects_active',
  'idx_registry_type_status',
  'idx_registry_project',
  'idx_registry_modified',
  'idx_registry_assoc_registry',
  'idx_registry_assoc_project',
  'idx_registry_xref_source',
  'idx_registry_xref_target',
  'idx_notifications_unread',
  'idx_path_history_project',
] as const;

const FEDERATION_FORBIDDEN_PERFORMANCE_OBJECTS = [
  'session_agents',
  'agent_task_affinity',
  'delegation_events',
  'retrieval_feedback',
  'validation_findings',
] as const;

interface ConnectionState {
  kind: ExactSnapshotDatabaseKind;
  vecLoadAttempted: boolean;
  vecLoaded: boolean;
}

const connectionStates = new WeakMap<Database, ConnectionState>();

export interface OpenExistingExactSnapshotOptions {
  path: string;
  kind: ExactSnapshotDatabaseKind;
  busyTimeoutMs?: number;
  /** Optional explicit extension path, primarily for runtime verification. */
  sqliteVecExtensionPath?: string;
}

export interface ExactSnapshotConnection {
  db: Database;
  path: string;
  kind: ExactSnapshotDatabaseKind;
  vecRequired: boolean;
  vecLoaded: boolean;
  busyTimeoutMs: number;
}

export interface SchemaInventoryEntry {
  type: string;
  name: string;
  tableName: string;
  normalizedSql: string | null;
}

export interface IdentityCounts {
  sourceAgentId: string;
  exact: number;
  caseInsensitive: number;
}

export interface ForeignKeyViolation {
  table: string;
  rowid: number | null;
  parent: string;
  fkid: number;
}

export interface DatabaseInspection {
  kind: ExactSnapshotDatabaseKind;
  path: string;
  schemaVersion: number;
  projectUuid: string | null;
  schemaInventory: SchemaInventoryEntry[];
  rowCounts: Record<string, number>;
  vecObjects: string[];
  ftsObjects: string[];
  identityCounts: IdentityCounts | null;
  integrityCheck: string[];
  foreignKeyViolations: ForeignKeyViolation[];
}

export interface InspectExactSnapshotOptions {
  sourceAgentId?: string;
  expectedProjectUuid?: string;
  expectedSchemaVersion?: number;
  minimumProjectSchemaVersion?: number;
}

export interface CreateExactSnapshotOptions extends InspectExactSnapshotOptions {
  sourcePath: string;
  destinationPath: string;
  kind: ExactSnapshotDatabaseKind;
  busyTimeoutMs?: number;
  sqliteVecExtensionPath?: string;
  /** Additional live directories that destinations must not be inside. */
  forbiddenLiveDirectories?: string[];
}

export interface ExactSnapshotResult {
  kind: ExactSnapshotDatabaseKind;
  sourcePath: string;
  destinationPath: string;
  sourceInspection: DatabaseInspection;
  snapshotInspection: DatabaseInspection;
  sourceVecLoaded: boolean;
  snapshotVecLoaded: boolean;
  tempSha256: string;
  snapshotSha256: string;
  sizeBytes: number;
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && 'code' in error &&
    ((error as NodeJS.ErrnoException).code === 'ENOENT' ||
      (error as NodeJS.ErrnoException).code === 'ENOTDIR');
}

function lexicalPathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

function comparablePath(path: string): string {
  const normalized = resolve(path).replaceAll('/', sep);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function samePath(a: string, b: string): boolean {
  return comparablePath(a) === comparablePath(b);
}

function pathIsInside(candidate: string, parent: string): boolean {
  const candidateComparable = comparablePath(candidate);
  const parentComparable = comparablePath(parent);
  const rel = relative(parentComparable, candidateComparable);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function hasLiveDirectoryComponent(path: string): boolean {
  const parts = resolve(path).split(/[\\/]+/u).map(part => part.toLowerCase());
  return parts.includes('.state') || parts.includes('.sams');
}

function requireAbsolutePath(path: string, label: string): string {
  if (!isAbsolute(path)) {
    throw new Error(`${label} must be absolute: ${path}`);
  }
  return resolve(path);
}

/**
 * Resolve an existing source and reject non-regular files and every lexical
 * path whose realpath differs (including symlink/junction parent escapes).
 */
export function validateExistingRegularFileRealpath(path: string): string {
  const absolute = requireAbsolutePath(path, 'Source database path');
  let lexicalStat;
  try {
    lexicalStat = lstatSync(absolute);
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new Error(`Source database does not exist: ${absolute}`);
    }
    throw error;
  }

  if (lexicalStat.isSymbolicLink()) {
    throw new Error(`Source database must not be a symlink or junction: ${absolute}`);
  }
  if (!lexicalStat.isFile()) {
    throw new Error(`Source database is not a regular file: ${absolute}`);
  }

  const real = realpathSync.native(absolute);
  if (absolute !== real) {
    throw new Error(`Source database path is not its exact realpath: ${absolute} -> ${real}`);
  }
  if (!statSync(real).isFile()) {
    throw new Error(`Source database realpath is not a regular file: ${real}`);
  }
  return real;
}

function validateBusyTimeout(value: number | undefined): number {
  const timeout = value ?? DEFAULT_EXACT_SNAPSHOT_BUSY_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 60_000) {
    throw new Error(`busyTimeoutMs must be an integer between 1 and 60000; received ${timeout}`);
  }
  return timeout;
}

function normalizeSchemaSql(sql: string | null): string | null {
  return sql === null ? null : sql.trim().replace(/\s+/gu, ' ');
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Exact-snapshot connections must be demonstrably closeable on Windows.
 * Database.query() caches statements; these helpers use prepare() and always
 * finalize instead, so db.close(true) can prove the handle was released.
 */
function queryAll<ReturnType>(
  db: Database,
  sql: string,
  ...params: SQLQueryBindings[]
): ReturnType[] {
  const statement = db.prepare<ReturnType, SQLQueryBindings[]>(sql);
  try {
    return statement.all(...params);
  } finally {
    statement.finalize();
  }
}

function queryGet<ReturnType>(
  db: Database,
  sql: string,
  ...params: SQLQueryBindings[]
): ReturnType | null {
  const statement = db.prepare<ReturnType, SQLQueryBindings[]>(sql);
  try {
    return statement.get(...params);
  } finally {
    statement.finalize();
  }
}

/** Query-only facade for existing validators that call Database.query(). */
function nonCachingQueryFacade(db: Database): Database {
  return {
    query(sql: string) {
      return {
        all: (...params: SQLQueryBindings[]) =>
          queryAll<Record<string, unknown>>(db, sql, ...params),
        get: (...params: SQLQueryBindings[]) =>
          queryGet<Record<string, unknown>>(db, sql, ...params),
      };
    },
  } as unknown as Database;
}

function detectVecObjects(db: Database): string[] {
  return queryAll<{ name: string }>(db,
    `SELECT name
       FROM sqlite_schema
      WHERE type = 'table'
        AND lower(COALESCE(sql, '')) GLOB '*using vec0*'
      ORDER BY name`,
  ).map(row => row.name);
}

/**
 * Load sqlite-vec once on a migration connection. A second call is a logic
 * error and federation connections are never eligible.
 */
export function loadSqliteVecExactlyOnce(
  connection: ExactSnapshotConnection,
  extensionPath = getLoadablePath(),
): void {
  const state = connectionStates.get(connection.db);
  if (!state) {
    throw new Error('Connection is not an exact-snapshot connection');
  }
  if (state.kind === 'federation') {
    throw new Error('sqlite-vec must never be loaded for federation');
  }
  if (state.vecLoadAttempted) {
    throw new Error('sqlite-vec load already attempted for this connection');
  }

  state.vecLoadAttempted = true;
  try {
    connection.db.loadExtension(extensionPath);
    const versionRow = queryGet<Record<string, unknown>>(
      connection.db,
      'SELECT vec_version() AS version',
    );
    if (!versionRow || typeof versionRow.version !== 'string') {
      throw new Error('sqlite-vec loaded but vec_version() did not return a version');
    }
    state.vecLoaded = true;
    connection.vecLoaded = true;
  } catch (error) {
    throw new Error(
      `sqlite-vec is required by the database but could not be loaded: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}

/**
 * Open a writable existing-only bun:sqlite connection. The only PRAGMAs
 * applied are a finite busy timeout and foreign-key enforcement.
 */
export function openExistingDatabaseForExactSnapshot(
  options: OpenExistingExactSnapshotOptions,
): ExactSnapshotConnection {
  const path = validateExistingRegularFileRealpath(options.path);
  const busyTimeoutMs = validateBusyTimeout(options.busyTimeoutMs);
  let db: Database | undefined;

  try {
    db = new Database(path, { create: false, readwrite: true });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec('PRAGMA foreign_keys = ON');

    const state: ConnectionState = {
      kind: options.kind,
      vecLoadAttempted: false,
      vecLoaded: false,
    };
    connectionStates.set(db, state);

    const vecObjects = detectVecObjects(db);
    if (options.kind === 'federation' && vecObjects.length > 0) {
      throw new Error(`Federation database contains forbidden vec0 objects: ${vecObjects.join(', ')}`);
    }

    const connection: ExactSnapshotConnection = {
      db,
      path,
      kind: options.kind,
      vecRequired: vecObjects.length > 0,
      vecLoaded: false,
      busyTimeoutMs,
    };

    if (connection.vecRequired) {
      loadSqliteVecExactlyOnce(connection, options.sqliteVecExtensionPath ?? getLoadablePath());
    }
    return connection;
  } catch (error) {
    if (db) {
      try { db.close(); } catch { /* retain the original failure */ }
      connectionStates.delete(db);
    }
    throw error;
  }
}

/**
 * Open an engine-enforced read-only connection for structured/semantic/full
 * verification. Unlike the VACUUM source opener, this connection cannot write.
 */
export function openExistingDatabaseReadOnlyForVerification(
  options: OpenExistingExactSnapshotOptions,
): ExactSnapshotConnection {
  const path = validateExistingRegularFileRealpath(options.path);
  const busyTimeoutMs = validateBusyTimeout(options.busyTimeoutMs);
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true, strict: true });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA query_only = ON');
    const state: ConnectionState = {
      kind: options.kind,
      vecLoadAttempted: false,
      vecLoaded: false,
    };
    connectionStates.set(db, state);
    const vecObjects = detectVecObjects(db);
    if (options.kind === 'federation' && vecObjects.length > 0) {
      throw new Error(`Federation database contains forbidden vec0 objects: ${vecObjects.join(', ')}`);
    }
    const connection: ExactSnapshotConnection = {
      db,
      path,
      kind: options.kind,
      vecRequired: vecObjects.length > 0,
      vecLoaded: false,
      busyTimeoutMs,
    };
    if (connection.vecRequired) {
      loadSqliteVecExactlyOnce(connection, options.sqliteVecExtensionPath ?? getLoadablePath());
    }
    return connection;
  } catch (error) {
    if (db) {
      try { db.close(); } catch { /* retain original failure */ }
      connectionStates.delete(db);
    }
    throw error;
  }
}

export function closeExactSnapshotConnection(connection: ExactSnapshotConnection): void {
  try {
    // Exact snapshots require proof that the handle closed. Bun suppresses
    // close failures by default, which can leave a Windows file lock alive.
    connection.db.close(true);
  } finally {
    connectionStates.delete(connection.db);
  }
}

function readSchemaInventory(db: Database): SchemaInventoryEntry[] {
  return queryAll<{
    type: string;
    name: string;
    tbl_name: string;
    sql: string | null;
  }>(db,
    `SELECT type, name, tbl_name, sql
       FROM sqlite_schema
      ORDER BY type, name, tbl_name`,
  ).map(row => ({
    type: row.type,
    name: row.name,
    tableName: row.tbl_name,
    normalizedSql: normalizeSchemaSql(row.sql),
  }));
}

function readAllTableRowCounts(
  db: Database,
  inventory: readonly SchemaInventoryEntry[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  const tableNames = inventory
    .filter(entry => entry.type === 'table')
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b));

  for (const table of tableNames) {
    const row = queryGet<{ cnt: number }>(db,
      `SELECT COUNT(*) AS cnt FROM ${quoteIdentifier(table)}`,
    );
    if (!row || typeof row.cnt !== 'number') {
      throw new Error(`Could not count rows in ${table}`);
    }
    counts[table] = row.cnt;
  }
  return counts;
}

function readSchemaVersion(db: Database): number {
  const exists = queryGet<{ cnt: number }>(db,
    "SELECT COUNT(*) AS cnt FROM sqlite_schema WHERE type='table' AND name='schema_migrations'",
  )?.cnt ?? 0;
  if (exists !== 1) {
    throw new Error('schema_migrations table is missing');
  }
  return queryGet<{ version: number | null }>(db,
    'SELECT MAX(version) AS version FROM schema_migrations',
  )?.version ?? 0;
}

function readProjectUuid(db: Database): string {
  const row = queryGet<{ value: string }>(db,
    "SELECT value FROM project_meta WHERE key='project_uuid'",
  );
  if (!row?.value?.trim()) {
    throw new Error('Project database is missing non-empty project_meta.project_uuid');
  }
  return row.value;
}

function readIdentityCounts(db: Database, sourceAgentId: string): IdentityCounts {
  const exact = queryGet<{ cnt: number }>(db,
    'SELECT COUNT(*) AS cnt FROM session_agents WHERE agent_id = ? COLLATE BINARY',
    sourceAgentId,
  )?.cnt ?? 0;
  const caseInsensitive = queryGet<{ cnt: number }>(db,
    'SELECT COUNT(*) AS cnt FROM session_agents WHERE agent_id = ? COLLATE NOCASE',
    sourceAgentId,
  )?.cnt ?? 0;
  if (exact !== caseInsensitive) {
    throw new Error(
      `Source identity has case variants: exact=${exact}, case-insensitive=${caseInsensitive}`,
    );
  }
  return { sourceAgentId, exact, caseInsensitive };
}

function verifyViewsQueryable(db: Database, inventory: readonly SchemaInventoryEntry[]): void {
  for (const view of inventory.filter(entry => entry.type === 'view')) {
    queryAll<Record<string, unknown>>(
      db,
      `SELECT * FROM ${quoteIdentifier(view.name)} LIMIT 0`,
    );
  }
}

function verifyFederationObjects(inventory: readonly SchemaInventoryEntry[]): void {
  const tableNames = new Set(inventory.filter(entry => entry.type === 'table').map(entry => entry.name));
  const indexNames = new Set(inventory.filter(entry => entry.type === 'index').map(entry => entry.name));
  const allNames = new Set(inventory.map(entry => entry.name));

  const missingTables = FEDERATION_REQUIRED_TABLES.filter(name => !tableNames.has(name));
  const missingIndexes = FEDERATION_REQUIRED_INDEXES.filter(name => !indexNames.has(name));
  const forbidden = FEDERATION_FORBIDDEN_PERFORMANCE_OBJECTS.filter(name => allNames.has(name));
  if (missingTables.length > 0 || missingIndexes.length > 0 || forbidden.length > 0) {
    throw new Error(
      `Federation schema verification failed: missing tables [${missingTables.join(', ') || 'none'}], ` +
      `missing indexes [${missingIndexes.join(', ') || 'none'}], ` +
      `forbidden performance objects [${forbidden.join(', ') || 'none'}]`,
    );
  }
}

export function inspectOpenDatabaseForExactSnapshot(
  connection: ExactSnapshotConnection,
  options: InspectExactSnapshotOptions = {},
): DatabaseInspection {
  const state = connectionStates.get(connection.db);
  if (!state) throw new Error('Connection is not an exact-snapshot connection');

  const inventory = readSchemaInventory(connection.db);
  const vecObjects = inventory
    .filter(entry => /\busing\s+vec0\b/iu.test(entry.normalizedSql ?? ''))
    .map(entry => entry.name);
  const ftsObjects = inventory
    .filter(entry => /\busing\s+fts5(?:vocab)?\b/iu.test(entry.normalizedSql ?? ''))
    .map(entry => entry.name);

  if (connection.kind === 'project' && vecObjects.length > 0 && !state.vecLoaded) {
    throw new Error('Project database contains vec0 objects but sqlite-vec is not loaded');
  }
  if (connection.kind === 'federation' && (vecObjects.length > 0 || state.vecLoaded)) {
    throw new Error('Federation database must not contain or load sqlite-vec');
  }

  const integrityRows = queryAll<Record<string, unknown>>(
    connection.db,
    'PRAGMA integrity_check',
  );
  const integrityCheck = integrityRows.map(row => String(Object.values(row)[0]));
  if (integrityCheck.length !== 1 || integrityCheck[0]?.toLowerCase() !== 'ok') {
    throw new Error(`SQLite integrity_check failed: ${integrityCheck.join('; ')}`);
  }

  const foreignKeyViolations = queryAll<ForeignKeyViolation>(connection.db,
    'PRAGMA foreign_key_check',
  );
  if (foreignKeyViolations.length > 0) {
    throw new Error(`SQLite foreign_key_check found ${foreignKeyViolations.length} violation(s)`);
  }

  const schemaVersion = readSchemaVersion(connection.db);
  let projectUuid: string | null = null;
  let identityCounts: IdentityCounts | null = null;

  if (connection.kind === 'project') {
    const minimum = options.minimumProjectSchemaVersion ?? DEFAULT_EXACT_SNAPSHOT_MIN_PROJECT_SCHEMA_VERSION;
    if (schemaVersion < minimum) {
      throw new Error(`Project schema version ${schemaVersion} is below required version ${minimum}`);
    }
    if (options.expectedSchemaVersion !== undefined && schemaVersion !== options.expectedSchemaVersion) {
      throw new Error(
        `Project schema version mismatch: expected ${options.expectedSchemaVersion}, found ${schemaVersion}`,
      );
    }
    const validationFacade = nonCachingQueryFacade(connection.db);
    assertPostV10SchemaInvariants(validationFacade, schemaVersion);

    const schemaStatus = verifySchema(validationFacade);
    if (!schemaStatus.is_complete) {
      throw new Error(`Project schema is incomplete: missing [${schemaStatus.tables_missing.join(', ')}]`);
    }

    projectUuid = readProjectUuid(connection.db);
    if (options.expectedProjectUuid !== undefined && projectUuid !== options.expectedProjectUuid) {
      throw new Error(`Project UUID mismatch: expected ${options.expectedProjectUuid}, found ${projectUuid}`);
    }
    identityCounts = readIdentityCounts(
      connection.db,
      options.sourceAgentId ?? DEFAULT_IDENTITY_SOURCE,
    );
  } else {
    verifyFederationObjects(inventory);
  }

  verifyViewsQueryable(connection.db, inventory);
  const rowCounts = readAllTableRowCounts(connection.db, inventory);

  return {
    kind: connection.kind,
    path: connection.path,
    schemaVersion,
    projectUuid,
    schemaInventory: inventory,
    rowCounts,
    vecObjects,
    ftsObjects,
    identityCounts,
    integrityCheck,
    foreignKeyViolations,
  };
}

export function inspectExistingDatabaseForExactSnapshot(
  openOptions: OpenExistingExactSnapshotOptions,
  inspectOptions: InspectExactSnapshotOptions = {},
): DatabaseInspection {
  const connection = openExistingDatabaseForExactSnapshot(openOptions);
  try {
    return inspectOpenDatabaseForExactSnapshot(connection, inspectOptions);
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

function stableValue(value: unknown): unknown {
  if (typeof value === 'bigint') return { bigint: value.toString() };
  if (value instanceof Uint8Array) {
    return { blobBase64: Buffer.from(value).toString('base64') };
  }
  if (value === undefined) return { undefined: true };
  return value;
}

/**
 * Deterministic logical digest for a caller-selected set of tables. Intended
 * for the read-only-source runtime spike, not as a replacement for direct
 * preimage comparison in later CP-060 phases.
 */
export function computeLogicalTableDigest(
  connection: ExactSnapshotConnection,
  tableNames: readonly string[],
): string {
  const tables = [...new Set(tableNames)].sort((a, b) => a.localeCompare(b));
  const payload: Array<{ table: string; columns: string[]; rows: string[] }> = [];

  for (const table of tables) {
    const exists = queryGet<{ cnt: number }>(connection.db,
      "SELECT COUNT(*) AS cnt FROM sqlite_schema WHERE type='table' AND name=?",
      table,
    )?.cnt ?? 0;
    if (exists !== 1) throw new Error(`Logical digest table does not exist: ${table}`);

    const columns = queryAll<{ name: string; hidden: number }>(connection.db,
      `PRAGMA table_xinfo(${quoteIdentifier(table)})`,
    ).filter(column => column.hidden === 0).map(column => column.name);
    const selection = columns.map(quoteIdentifier).join(', ');
    const rows = queryAll<Record<string, unknown>>(connection.db,
      `SELECT ${selection} FROM ${quoteIdentifier(table)}`,
    ).map(row => JSON.stringify(columns.map(column => stableValue(row[column]))));
    rows.sort();
    payload.push({ table, columns, rows });
  }

  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function assertMatchingDatabaseInspections(
  source: DatabaseInspection,
  snapshot: DatabaseInspection,
): void {
  const mismatches: string[] = [];
  if (source.kind !== snapshot.kind) mismatches.push('database kind');
  if (source.schemaVersion !== snapshot.schemaVersion) mismatches.push('schema version');
  if (source.projectUuid !== snapshot.projectUuid) mismatches.push('project UUID');
  if (JSON.stringify(source.schemaInventory) !== JSON.stringify(snapshot.schemaInventory)) {
    mismatches.push('schema-object inventory');
  }
  if (JSON.stringify(source.rowCounts) !== JSON.stringify(snapshot.rowCounts)) {
    mismatches.push('table row counts');
  }
  if (JSON.stringify(source.vecObjects) !== JSON.stringify(snapshot.vecObjects)) {
    mismatches.push('vec0 object set');
  }
  if (JSON.stringify(source.ftsObjects) !== JSON.stringify(snapshot.ftsObjects)) {
    mismatches.push('FTS object set');
  }
  if (JSON.stringify(source.identityCounts) !== JSON.stringify(snapshot.identityCounts)) {
    mismatches.push('source identity counts');
  }

  if (mismatches.length > 0) {
    throw new Error(`Exact snapshot verification mismatch: ${mismatches.join(', ')}`);
  }
}

function validateDestinationPath(
  sourceRealpath: string,
  destinationPath: string,
  forbiddenLiveDirectories: readonly string[],
): { destination: string; parent: string; tempPrefix: string } {
  const destination = requireAbsolutePath(destinationPath, 'Snapshot destination path');
  if (samePath(sourceRealpath, destination)) {
    throw new Error('Snapshot destination resolves to the source database path');
  }
  if (hasLiveDirectoryComponent(destination)) {
    throw new Error(`Snapshot destination must not be inside a live .state/.sams directory: ${destination}`);
  }
  if (lexicalPathExists(destination)) {
    throw new Error(`Snapshot destination already exists: ${destination}`);
  }

  const parent = dirname(destination);
  const parentStat = lstatSync(parent);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Snapshot destination parent must be a real directory: ${parent}`);
  }
  const parentReal = realpathSync.native(parent);
  if (parent !== parentReal) {
    throw new Error(`Snapshot destination parent is not its exact realpath: ${parent} -> ${parentReal}`);
  }

  for (const liveDirectory of forbiddenLiveDirectories) {
    const liveAbsolute = requireAbsolutePath(liveDirectory, 'Forbidden live directory');
    const liveReal = lexicalPathExists(liveAbsolute) ? realpathSync.native(liveAbsolute) : liveAbsolute;
    if (pathIsInside(destination, liveReal)) {
      throw new Error(`Snapshot destination is inside a forbidden live directory: ${liveReal}`);
    }
  }

  const tempPrefix = `${basename(destination)}.tmp-`;
  const stale = readdirSync(parent).filter(name => name.startsWith(tempPrefix));
  if (stale.length > 0) {
    throw new Error(`Stale or concurrent snapshot temp output exists: ${stale.join(', ')}`);
  }
  return { destination, parent, tempPrefix };
}

export function escapeSqliteStringLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

function assertNoSidecars(path: string): void {
  const sidecars = ['-wal', '-shm', '-journal'].filter(suffix => lexicalPathExists(`${path}${suffix}`));
  if (sidecars.length > 0) {
    throw new Error(`Snapshot has sidecar files after clean close: ${sidecars.join(', ')}`);
  }
}

async function sha256File(path: string): Promise<string> {
  return await new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    let digest: string | undefined;
    let settled = false;
    stream.on('error', error => {
      settled = true;
      rejectHash(error);
    });
    stream.on('data', chunk => hash.update(chunk));
    // On Windows, resolving at `end` can race the file-descriptor close and
    // make the immediately following atomic rename fail with EBUSY.
    stream.on('end', () => { digest = hash.digest('hex'); });
    stream.on('close', () => {
      if (settled) return;
      settled = true;
      if (digest !== undefined) {
        resolveHash(digest);
      } else {
        rejectHash(new Error(`Snapshot hash stream closed before reaching end: ${path}`));
      }
    });
  });
}

function removeOwnedOutput(path: string): void {
  for (const candidate of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    try {
      if (lexicalPathExists(candidate)) unlinkSync(candidate);
    } catch {
      // Preserve the primary failure; callers still receive a hard failure.
    }
  }
}

/**
 * Create and verify one full exact snapshot. The destination must not exist.
 */
export async function createExactSnapshot(
  options: CreateExactSnapshotOptions,
): Promise<ExactSnapshotResult> {
  const sourcePath = validateExistingRegularFileRealpath(options.sourcePath);
  const destinationInfo = validateDestinationPath(
    sourcePath,
    options.destinationPath,
    options.forbiddenLiveDirectories ?? [],
  );
  const tempPath = `${destinationInfo.destination}.tmp-${process.pid}-${randomUUID()}`;
  if (lexicalPathExists(tempPath)) {
    throw new Error(`Generated snapshot temp output unexpectedly exists: ${tempPath}`);
  }

  let sourceConnection: ExactSnapshotConnection | undefined;
  let snapshotConnection: ExactSnapshotConnection | undefined;
  let tempOwned = false;
  let finalOwned = false;

  try {
    sourceConnection = openExistingDatabaseForExactSnapshot({
      path: sourcePath,
      kind: options.kind,
      busyTimeoutMs: options.busyTimeoutMs,
      sqliteVecExtensionPath: options.sqliteVecExtensionPath,
    });
    const sourceVecLoaded = sourceConnection.vecLoaded;
    const sourceInspection = inspectOpenDatabaseForExactSnapshot(sourceConnection, options);

    const escapedTempPath = escapeSqliteStringLiteral(tempPath);
    try {
      sourceConnection.db.exec(`VACUUM INTO '${escapedTempPath}'`);
      tempOwned = true;
    } catch (error) {
      tempOwned = lexicalPathExists(tempPath);
      throw new Error(
        `VACUUM INTO failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      closeExactSnapshotConnection(sourceConnection);
      sourceConnection = undefined;
    }

    snapshotConnection = openExistingDatabaseForExactSnapshot({
      path: tempPath,
      kind: options.kind,
      busyTimeoutMs: options.busyTimeoutMs,
      sqliteVecExtensionPath: options.sqliteVecExtensionPath,
    });
    const snapshotVecLoaded = snapshotConnection.vecLoaded;
    const snapshotInspection = inspectOpenDatabaseForExactSnapshot(snapshotConnection, {
      ...options,
      expectedProjectUuid: sourceInspection.projectUuid ?? options.expectedProjectUuid,
      expectedSchemaVersion: sourceInspection.schemaVersion,
    });
    assertMatchingDatabaseInspections(sourceInspection, snapshotInspection);

    closeExactSnapshotConnection(snapshotConnection);
    snapshotConnection = undefined;
    assertNoSidecars(tempPath);

    const tempSha256 = await sha256File(tempPath);
    if (lexicalPathExists(destinationInfo.destination)) {
      throw new Error(`Snapshot destination appeared before atomic rename: ${destinationInfo.destination}`);
    }
    renameSync(tempPath, destinationInfo.destination);
    tempOwned = false;
    finalOwned = true;
    assertNoSidecars(destinationInfo.destination);

    const snapshotSha256 = await sha256File(destinationInfo.destination);
    if (snapshotSha256 !== tempSha256) {
      throw new Error(`Snapshot hash changed after atomic rename: ${tempSha256} -> ${snapshotSha256}`);
    }

    return {
      kind: options.kind,
      sourcePath,
      destinationPath: destinationInfo.destination,
      sourceInspection,
      snapshotInspection: {
        ...snapshotInspection,
        path: destinationInfo.destination,
      },
      sourceVecLoaded,
      snapshotVecLoaded,
      tempSha256,
      snapshotSha256,
      sizeBytes: statSync(destinationInfo.destination).size,
    };
  } catch (error) {
    if (sourceConnection) {
      try { closeExactSnapshotConnection(sourceConnection); } catch { /* retain primary failure */ }
    }
    if (snapshotConnection) {
      try { closeExactSnapshotConnection(snapshotConnection); } catch { /* retain primary failure */ }
    }
    if (tempOwned) removeOwnedOutput(tempPath);
    if (finalOwned) removeOwnedOutput(destinationInfo.destination);
    throw error;
  }
}
