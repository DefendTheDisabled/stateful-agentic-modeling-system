/**
 * CP-stm-080 Part C audit follow-up (opener inventory) — `bootstrapProject` must write its
 * AGENTS.md entries' vectors on a connection that has sqlite-vec loaded.
 *
 * bootstrap opens its writer `db` with `openDatabase` and loads vec0 only on a separate
 * `internalDb` (which creates the vec schema and is then closed). The AGENTS.md scan's real
 * `writeEntry` calls then insert vectors through the module-less `db`, so every bootstrap entry
 * ended `pending` (Part C) — before Part C, falsely `complete`. These tests run the actual
 * `bootstrapProject` on a wholly owned fresh-no-legacy fixture with `environment: {}` (no
 * workspace root, so no federation registration and no live state is reachable).
 */

import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bootstrapProject } from '../../src/migration/bootstrap.js';
import { loadExtensions } from '../../src/core/database.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { cleanupDb } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const AGENTS_MD = `# AGENTS.md - CP-080 Bootstrap Fixture

## Repository Overview

A fixture project whose bootstrap entries must carry real vectors.

## Build/Lint/Test Commands

\`\`\`bash
bun --no-env-file run test
\`\`\`

## File Conventions

| Extension | Purpose |
|-----------|---------|
| .ts | TypeScript source |
`;

/**
 * Scalar provider: mock vectors, attributed `cpu/q8` in explicit CPU-only mode.
 *
 * CP-stm-106 §2.1/§2.4.3: a vector is stored only with a complete attribution (binding plus the
 * model and tokenizer manifests that define its space), and `cpu/q8` is admitted only in explicit
 * CPU-only mode. A bare binding label (the pre-CP-106 shape) is `unknown_binding` and stays pending.
 */
function attributedProvider(): EmbeddingProvider {
  const mock = new MockEmbeddingProvider();
  const attribution = { binding: 'cpu/q8', modelArtifactManifest: '3'.repeat(64), tokenizerArtifactManifest: '4'.repeat(64) } as const;
  return {
    dimensions: 768,
    modelId: EMBEDDING_MODEL_ID,
    embeddingMode: 'cpu_only',
    embedDocument: text => mock.embedDocument(text),
    embedQuery: text => mock.embedQuery(text),
    embedDocumentAttributed: async text => ({ vector: await mock.embedDocument(text), binding: 'cpu/q8', attribution }),
  };
}

function bytesOf(vector: Float32Array): number[] {
  return Array.from(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
}

interface EntryState {
  content: string;
  embedding_status: string;
  vector: number[] | null;
  attribution: { execution_binding: string; embedding_path: string; basis: string } | null;
}

/** Independent module-loaded reader opened after bootstrap closed its connections. */
function readEntries(dbPath: string, entryIds: string[]): EntryState[] {
  const conn = new Database(dbPath);
  try {
    expect(loadExtensions(conn).vecLoaded).toBe(true);
    return entryIds.map(entryId => {
      const row = conn.prepare('SELECT id, content, embedding_status FROM state_entries WHERE entry_id = ?')
        .get(entryId) as { id: number; content: string; embedding_status: string };
      const vector = conn.prepare('SELECT content_embedding FROM vec_state_entries WHERE rowid = ?')
        .get(row.id) as { content_embedding: Uint8Array } | null;
      // CP-stm-106 §2.4.2: new code records vector_provenance; vector_attribution is no longer written.
      const attribution = conn.prepare(
        "SELECT execution_binding, embedding_path, basis FROM vector_provenance WHERE vec_table = 'vec_state_entries' AND vec_rowid = ?",
      ).get(row.id) as { execution_binding: string; embedding_path: string; basis: string } | null;
      return {
        content: row.content,
        embedding_status: row.embedding_status,
        vector: vector ? Array.from(vector.content_embedding) : null,
        attribution: attribution ? { ...attribution } : null,
      };
    });
  } finally {
    cleanupDb(conn);
  }
}

describe('bootstrapProject writes AGENTS.md entries with real vectors', () => {
  test('fresh-no-legacy bootstrap: all three scanned entries are complete with native vectors and cpu/q8 scalar attribution', async () => {
    const projectPath = createIsolatedTestDir('cp080-bootstrap-');
    writeFileSync(join(projectPath, 'AGENTS.md'), AGENTS_MD, 'utf-8');

    const result = await bootstrapProject(projectPath, {
      stateClassification: 'fresh-no-legacy',
      projectId: 'cp080-bootstrap',
      projectName: 'cp080-bootstrap',
      embeddingProvider: attributedProvider(),
      environment: {},
    });

    expect(result.vecAvailable).toBe(true);
    expect(result.migrationResult.success).toBe(true);
    expect(result.federationRegistered).toBe(false);
    expect(result.scannedEntryIds).toHaveLength(3);

    const entries = readEntries(result.dbPath, result.scannedEntryIds);
    for (const entry of entries) {
      expect(entry.embedding_status).toBe('complete');
      expect(entry.vector).toEqual(bytesOf((await new MockEmbeddingProvider().embedDocument(entry.content))!));
      expect(entry.attribution).toEqual({ execution_binding: 'cpu/q8', embedding_path: 'scalar', basis: 'produced' });
    }
  });

  test('preservation control: when SQLite fails every vec0 load, bootstrap still completes and its entries wait as pending', async () => {
    const projectPath = createIsolatedTestDir('cp080-bootstrap-noext-');
    writeFileSync(join(projectPath, 'AGENTS.md'), AGENTS_MD, 'utf-8');
    const missing = join(createIsolatedTestDir('cp080-bootstrap-missing-'), 'no-such-vec0-extension');

    // The REAL loader, handed a path that does not exist: a genuine sqlite3_load_extension failure.
    const proto = Database.prototype as unknown as { loadExtension: (...args: unknown[]) => unknown };
    const original = proto.loadExtension;
    const attempts: string[] = [];
    proto.loadExtension = function (this: Database) {
      try {
        return original.call(this, missing);
      } catch (err) {
        attempts.push(err instanceof Error ? err.message : String(err));
        throw err;
      }
    };
    let result: Awaited<ReturnType<typeof bootstrapProject>>;
    try {
      result = await bootstrapProject(projectPath, {
        stateClassification: 'fresh-no-legacy',
        projectId: 'cp080-bootstrap-noext',
        projectName: 'cp080-bootstrap-noext',
        embeddingProvider: attributedProvider(),
        environment: {},
      });
    } finally {
      proto.loadExtension = original;
    }

    expect(attempts.length).toBeGreaterThan(0);
    expect(result.vecAvailable).toBe(false);
    expect(result.migrationResult.success).toBe(true);
    expect(result.scannedEntryIds).toHaveLength(3);
    const conn = new Database(result.dbPath, { readonly: true });
    try {
      expect(conn.prepare("SELECT name FROM sqlite_master WHERE name = 'vec_state_entries'").get()).toBeNull();
      const statuses = conn.prepare(
        `SELECT embedding_status FROM state_entries WHERE entry_id IN (${result.scannedEntryIds.map(() => '?').join(', ')})`,
      ).all(...result.scannedEntryIds) as Array<{ embedding_status: string }>;
      expect(statuses.map(row => row.embedding_status)).toEqual(['pending', 'pending', 'pending']);
    } finally {
      cleanupDb(conn);
    }
  });
});
