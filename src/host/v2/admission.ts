import { Database } from 'bun:sqlite';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getMigrationManifest } from '../../core/migrations.js';
import { FEDERATION_DDL, ensureFederationProjectsShape } from '../../core/federation.js';
import { discoverWorkspaceRoot } from '../../plugin/index.js';
import { setRemoteDatabaseAdmission } from '../../core/remote-admission.js';
import { SAMSError } from '../../errors.js';
import type { SamsConfig } from '../../plugin/config.js';

const known = new Map(getMigrationManifest().map(row => [row.version, row.name]));
type SchemaObject = { type: string; name: string; tbl_name: string; sql: string | null };
let federationShape: Map<string, SchemaObject & { columns: Set<string> }> | undefined;
function rows<T>(db: Database, sql: string, ...bindings: string[]): T[] {
  const statement = db.prepare(sql);
  try { return statement.all(...bindings) as T[]; } finally { statement.finalize(); }
}
function refuse(): never {
  throw new SAMSError('NEWER_SAMS_DATABASE', 'This SAMS database was migrated by a newer SAMS version; this SAMS will not open or write it.');
}
function admitFederationShape(db: Database): void {
  const objects = (db: Database) => rows<SchemaObject>(db, 'SELECT type, name, tbl_name, sql FROM sqlite_master');
  const columns = (db: Database, name: string) => rows<{ name: string }>(db,
    'SELECT name FROM pragma_table_xinfo(?)', name).map(row => row.name);
  // Derive the allowed shape from the actual 3.x DDL, in memory only. No second
  // hand-maintained schema, file creation or writable target connection.
  if (!federationShape) {
    const model = new Database(':memory:');
    try {
      model.exec(FEDERATION_DDL);
      // CP-094 installs the active-path index after the base DDL; derive that real closure too.
      ensureFederationProjectsShape(model);
      federationShape = new Map(objects(model).map(row => [row.name,
        { ...row, columns: new Set(row.type === 'table' ? columns(model, row.name) : []) }]));
    } finally { model.close(); }
  }
  for (const object of objects(db)) {
    const expected = federationShape.get(object.name);
    if (!expected || object.type !== expected.type || object.tbl_name !== expected.tbl_name) refuse();
    if (object.type === 'table') {
      if (columns(db, object.name).some(column => !expected.columns.has(column))) refuse();
    } else if (object.sql !== expected.sql) refuse();
  }
}

/**
 * Read WAL too: immutable=1 would silently miss another window's migration stamps. Returns the highest admitted stamp
 * (0 when there are none, or when a project database has tables but no stamp table), or undefined when the file is
 * absent or holds no tables.
 */
export function admitDatabase(path: string, federation = false): number | undefined {
  try { statSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const db = new Database(path, { readonly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    if (federation) admitFederationShape(db);
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
    let exists: unknown;
    try { exists = table.get(); } finally { table.finalize(); }
    if (!exists) {
      // Release item D (review D-01): tables but no stamp table is an existing database whose stamps are lost or
      // predate them, not a new one: 0, so it is backed up before the runner applies migrations from 1.
      if (federation) return undefined;
      const content = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1");
      try { return content.get() ? 0 : undefined; } finally { content.finalize(); }
    }
    const statement = db.prepare('SELECT version, name FROM schema_migrations');
    let highest = 0;
    try {
      for (const row of statement.all() as Array<{ version: number; name: string }>) {
        if (federation || known.get(row.version) !== row.name) {
          refuse();
        }
        highest = Math.max(highest, row.version);
      }
    } finally { statement.finalize(); }
    if (highest === 0 && !federation) {
      // An empty stamp table and nothing else: an initialization that stopped before its first migration.
      const content = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' LIMIT 1");
      try { if (!content.get()) return undefined; } finally { content.finalize(); }
    }
    return highest;
  } finally { db.close(); }
}

/**
 * Admit the project's database, its federation and their related stores. Returns the project database's highest
 * stamp (undefined when it has no stamp table yet), which the host uses to see whether a migration is due.
 */
export function admitStoredSchemas(project: string, config: SamsConfig, environment: NodeJS.ProcessEnv, admitPath?: (path: string) => void): number | undefined {
  const projectDb = join(project, '.state', 'sams.db');
  const root = discoverWorkspaceRoot(config.federation_root, project, environment);
  admitPath?.(projectDb);
  if (config.backup_path) admitPath?.(config.backup_path);
  if (root) {
    // Contained setup pins config.federation_root to the home's absolute option (or false).
    // That option grants this federation endpoint, not another project/storage root. Keep
    // project DBs, backups, the registry and remote targets under their own path checks.
    // Reopen this boundary if contained setup ever permits another selector to choose it.
    const registry = join(root, '_dev-registry');
    if (existsSync(registry)) admitPath?.(join(registry, '.state', 'sams.db'));
  }
  const projectVersion = admitDatabase(projectDb);
  if (root) admitDatabase(join(root, '.sams', 'federation.db'), true);
  // Packet policy, not activation state: peer activations retain it after this one disposes.
  setRemoteDatabaseAdmission(admitDatabase);
  return projectVersion;
}
