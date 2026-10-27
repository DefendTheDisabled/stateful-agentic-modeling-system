import { Database } from 'bun:sqlite';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { getMigrationManifest } from '../../core/migrations.js';
import { discoverWorkspaceRoot } from '../../plugin/index.js';
import { setRemoteDatabaseAdmission } from '../../core/remote-admission.js';
import { SAMSError } from '../../errors.js';
import type { SamsConfig } from '../../plugin/config.js';

const known = new Map(getMigrationManifest().map(row => [row.version, row.name]));

/** Read WAL too: immutable=1 would silently miss another window's migration stamps. */
export function admitDatabase(path: string, federation = false): void {
  try { statSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const db = new Database(path, { readonly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
    let exists: unknown;
    try { exists = table.get(); } finally { table.finalize(); }
    if (!exists) return;
    const statement = db.prepare('SELECT version, name FROM schema_migrations');
    try {
      for (const row of statement.all() as Array<{ version: number; name: string }>) {
        if (federation || known.get(row.version) !== row.name) {
          throw new SAMSError('NEWER_SAMS_DATABASE', 'This SAMS database was migrated by a newer SAMS version; this SAMS will not open or write it.');
        }
      }
    } finally { statement.finalize(); }
  } finally { db.close(); }
}

export function admitStoredSchemas(project: string, config: SamsConfig, environment: NodeJS.ProcessEnv): void {
  admitDatabase(join(project, '.state', 'sams.db'));
  const root = discoverWorkspaceRoot(config.federation_root, project, environment);
  if (root) admitDatabase(join(root, '.sams', 'federation.db'), true);
  // Packet policy, not activation state: peer activations retain it after this one disposes.
  setRemoteDatabaseAdmission(admitDatabase);
}
