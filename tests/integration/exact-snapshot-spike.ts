/**
 * CP-060 Phase 1 source-backed exact-snapshot spike runner.
 *
 * This file is intentionally not a bun:test test: Principal runs it manually
 * only after the user approves the real read-source paths. It never writes to
 * the source database. The only database file it creates is --destination.
 * Audit JSON is emitted to stdout so the operator can capture it in the
 * approved migration-run directory.
 *
 * Example (do not run without source approval):
 *   bun run tests/integration/exact-snapshot-spike.ts \
 *     --kind project \
 *     --source <approved-existing-sams.db> \
 *     --destination <new-external-snapshot.db> \
 *     --expected-project-uuid <uuid> \
 *     --expected-schema-version 10
 */

import {
  assertMatchingDatabaseInspections,
  closeExactSnapshotConnection,
  computeLogicalTableDigest,
  createExactSnapshot,
  inspectOpenDatabaseForExactSnapshot,
  openExistingDatabaseForExactSnapshot,
} from '../../src/migration/exact-snapshot.js';
import type {
  DatabaseInspection,
  ExactSnapshotDatabaseKind,
} from '../../src/migration/exact-snapshot.js';

export interface SpikeArguments {
  kind: ExactSnapshotDatabaseKind;
  source: string;
  destination: string;
  expectedProjectUuid?: string;
  expectedSchemaVersion?: number;
  logicalTables: string[];
}

interface SourceCapture {
  inspection: DatabaseInspection;
  logicalDigest: string;
  counters: Record<string, string>;
}

const PROJECT_LOGICAL_TABLES = [
  'project_meta',
  'schema_migrations',
  'state_entries',
  'session_agents',
] as const;

const FEDERATION_LOGICAL_TABLES = [
  'projects',
  'registry_entries',
  'user_preferences',
  'schema_migrations',
] as const;

function parseArguments(argv: string[]): SpikeArguments {
  let kind: ExactSnapshotDatabaseKind | undefined;
  let source: string | undefined;
  let destination: string | undefined;
  let expectedProjectUuid: string | undefined;
  let expectedSchemaVersion: number | undefined;
  const logicalTables: string[] = [];

  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const next = (): string => {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
      return value;
    };

    switch (flag) {
      case '--kind': {
        const value = next();
        if (value !== 'project' && value !== 'federation') {
          throw new Error(`--kind must be project or federation; received ${value}`);
        }
        kind = value;
        break;
      }
      case '--source': source = next(); break;
      case '--destination': destination = next(); break;
      case '--expected-project-uuid': expectedProjectUuid = next(); break;
      case '--expected-schema-version': {
        const value = Number(next());
        if (!Number.isSafeInteger(value) || value < 0) {
          throw new Error('--expected-schema-version must be a non-negative integer');
        }
        expectedSchemaVersion = value;
        break;
      }
      case '--logical-table': logicalTables.push(next()); break;
      default: throw new Error(`Unknown argument: ${flag}`);
    }
  }

  if (!kind || !source || !destination) {
    throw new Error('--kind, --source, and --destination are required');
  }
  if (kind === 'project' && (!expectedProjectUuid || expectedSchemaVersion === undefined)) {
    throw new Error('Project spikes require --expected-project-uuid and --expected-schema-version');
  }
  if (kind === 'federation' && (expectedProjectUuid || expectedSchemaVersion !== undefined)) {
    throw new Error('Federation spikes must not provide project UUID/schema expectations');
  }

  return {
    kind,
    source,
    destination,
    expectedProjectUuid,
    expectedSchemaVersion,
    logicalTables: logicalTables.length > 0
      ? logicalTables
      : [...(kind === 'project' ? PROJECT_LOGICAL_TABLES : FEDERATION_LOGICAL_TABLES)],
  };
}

function readCounterValues(
  kind: ExactSnapshotDatabaseKind,
  sourcePath: string,
): Record<string, string> {
  const connection = openExistingDatabaseForExactSnapshot({ path: sourcePath, kind });
  try {
    const sql = kind === 'project'
      ? `SELECT key, value FROM project_meta
          WHERE lower(key) LIKE '%counter%'
             OR key IN ('entry_sequence', 'migration_status')
          ORDER BY key`
      : `SELECT key, value FROM user_preferences
          WHERE lower(key) LIKE '%counter%'
          ORDER BY key`;
    const statement = connection.db.prepare<{ key: string; value: string }, []>(sql);
    try {
      return Object.fromEntries(statement.all().map(row => [row.key, row.value]));
    } finally {
      statement.finalize();
    }
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

function captureSource(args: SpikeArguments): SourceCapture {
  const connection = openExistingDatabaseForExactSnapshot({
    path: args.source,
    kind: args.kind,
  });
  try {
    return {
      inspection: inspectOpenDatabaseForExactSnapshot(connection, {
        expectedProjectUuid: args.expectedProjectUuid,
        expectedSchemaVersion: args.expectedSchemaVersion,
      }),
      logicalDigest: computeLogicalTableDigest(connection, args.logicalTables),
      counters: readCounterValues(args.kind, args.source),
    };
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

export async function runExactSnapshotSpike(args: SpikeArguments): Promise<Record<string, unknown>> {
  const startedAt = new Date().toISOString();
  const before = captureSource(args);
  const snapshot = await createExactSnapshot({
    sourcePath: args.source,
    destinationPath: args.destination,
    kind: args.kind,
    expectedProjectUuid: args.expectedProjectUuid,
    expectedSchemaVersion: args.expectedSchemaVersion,
  });
  const after = captureSource(args);

  assertMatchingDatabaseInspections(before.inspection, snapshot.sourceInspection);
  assertMatchingDatabaseInspections(before.inspection, after.inspection);
  if (before.logicalDigest !== after.logicalDigest) {
    throw new Error(`Source logical digest changed: ${before.logicalDigest} -> ${after.logicalDigest}`);
  }
  if (JSON.stringify(before.counters) !== JSON.stringify(after.counters)) {
    throw new Error('Source project/federation counters changed during the spike');
  }

  return {
    status: 'PASS',
    startedAt,
    completedAt: new Date().toISOString(),
    command: process.argv,
    kind: args.kind,
    sourcePath: snapshot.sourcePath,
    destinationPath: snapshot.destinationPath,
    logicalTables: args.logicalTables,
    before,
    after,
    snapshot,
  };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const startedAt = new Date().toISOString();
  try {
    const args = parseArguments(argv);
    console.log(JSON.stringify(await runExactSnapshotSpike(args), null, 2));
  } catch (error) {
    console.error(JSON.stringify({
      status: 'FAIL',
      startedAt,
      completedAt: new Date().toISOString(),
      command: process.argv,
      error: error instanceof Error ? error.message : String(error),
    }, null, 2));
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
