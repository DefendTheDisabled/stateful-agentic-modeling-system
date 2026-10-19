/**
 * Tests for Module 9 — Bootstrap & Project Initialization
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { bootstrapProject as bootstrapProjectRaw } from '../../src/migration/bootstrap.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { applySchema } from '../../src/core/schema.js';
import { getIsolatedFixturePath } from '../fixtures/isolation-paths.js';

// ─── Test fixtures ──────────────────────────────────────────

const TEST_DIR = getIsolatedFixturePath('bootstrap');

const bootstrapProject = (
  projectPath: string,
  options: Omit<NonNullable<Parameters<typeof bootstrapProjectRaw>[1]>, 'stateClassification'> = {},
) => bootstrapProjectRaw(projectPath, {
  stateClassification: 'fresh-no-legacy',
  ...options,
});

function setupTestDir(): string {
  const dir = join(TEST_DIR, `proj-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupTestDir(): void {
  try {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true, force: true });
    }
  } catch { /* best effort */ }
}

// ─── bootstrapProject tests ─────────────────────────────────

describe('bootstrapProject', () => {
  afterEach(() => {
    cleanupTestDir();
  });

  test('creates .state directory and database', async () => {
    const projDir = setupTestDir();
    const result = await bootstrapProject(projDir, { skipAgentsScan: true });

    expect(existsSync(join(projDir, '.state'))).toBe(true);
    expect(existsSync(result.dbPath)).toBe(true);
    expect(result.dbPath).toContain('.state');
    expect(result.dbPath).toContain('sams.db');
  });

  test('populates project_meta with required keys', async () => {
    const projDir = setupTestDir();
    const result = await bootstrapProject(projDir, {
      projectId: 'test-proj',
      projectName: 'Test Project',
      skipAgentsScan: true,
    });

    // Open the database and verify meta
    const db = new Database(result.dbPath, { readonly: true });
    const rows = db.query<{ key: string; value: string }, []>(
      `SELECT key, value FROM project_meta ORDER BY key`
    ).all();
    db.close();

    const meta = new Map(rows.map(r => [r.key, r.value]));
    expect(meta.get('project_id')).toBe('test-proj');
    expect(meta.get('project_name')).toBe('Test Project');
    expect(meta.get('state_source')).toBe('sams');
    expect(meta.get('migration_status')).toBe('adopted');
    // CP-050: schema_version (Change 5, vestigial) and hook_enabled (Change 3, CONFIG) are
    // no longer seeded into project_meta.
    expect(meta.has('schema_version')).toBe(false);
    expect(meta.has('hook_enabled')).toBe(false);
    expect(meta.get('entry_sequence')).toBe('0');
    expect(meta.get('session_counter')).toBe('0');
    expect(meta.has('created_at')).toBe(true);
  });

  test('returns successful migration result', async () => {
    const projDir = setupTestDir();
    const result = await bootstrapProject(projDir, { skipAgentsScan: true });

    expect(result.migrationResult.success).toBe(true);
    expect(result.migrationResult.current_version).toBeGreaterThanOrEqual(1);
  });

  test('derives project ID from directory name', async () => {
    const projDir = setupTestDir();
    const result = await bootstrapProject(projDir, { skipAgentsScan: true });

    // Should derive from directory basename
    expect(result.projectId).toBeTruthy();
    expect(result.projectId.length).toBeGreaterThan(0);
    // Should not contain invalid chars
    expect(result.projectId).toMatch(/^[a-z0-9_-]+$/);
  });

  test('uses explicit projectId and projectName when provided', async () => {
    const projDir = setupTestDir();
    const result = await bootstrapProject(projDir, {
      projectId: 'my-custom-id',
      projectName: 'My Custom Project',
      skipAgentsScan: true,
    });

    expect(result.projectId).toBe('my-custom-id');
    expect(result.projectName).toBe('My Custom Project');
  });

  test('is idempotent — running twice does not fail', async () => {
    const projDir = setupTestDir();
    const result1 = await bootstrapProject(projDir, {
      projectId: 'idem-test',
      skipAgentsScan: true,
    });
    const result2 = await bootstrapProject(projDir, {
      projectId: 'idem-test',
      skipAgentsScan: true,
    });

    expect(result1.dbPath).toBe(result2.dbPath);
    expect(result2.migrationResult.success).toBe(true);
  });

  test('schema is complete after bootstrap', async () => {
    const projDir = setupTestDir();
    const result = await bootstrapProject(projDir, { skipAgentsScan: true });

    const db = new Database(result.dbPath, { readonly: true });
    const tables = db.query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`
    ).all();
    db.close();

    const tableNames = tables.map(t => t.name);
    // Core tables must exist
    expect(tableNames).toContain('state_entries');
    expect(tableNames).toContain('project_meta');
    expect(tableNames).toContain('sessions');
    expect(tableNames).toContain('state_history');
    expect(tableNames).toContain('write_audit_log');
    expect(tableNames).toContain('injection_log');
    expect(tableNames).toContain('schema_migrations');
  });

  test('refuses to infer freshness when explicit fresh/no-legacy classification is absent', async () => {
    const projDir = setupTestDir();

    await expect(bootstrapProjectRaw(projDir, { skipAgentsScan: true } as any))
      .rejects.toThrow(/fresh-no-legacy/i);
    expect(existsSync(join(projDir, '.state'))).toBe(false);
  });

  test('AGENTS.md presence is never the freshness classifier and bootstrap creates no markdown state', async () => {
    const projDir = setupTestDir();
    writeFileSync(join(projDir, 'AGENTS.md'), '# Test Project\n\n## Overview\n\nExisting instructions.\n');

    await expect(bootstrapProjectRaw(projDir, { skipAgentsScan: true } as any))
      .rejects.toThrow(/fresh-no-legacy/i);
    expect(existsSync(join(projDir, '.state'))).toBe(false);

    await bootstrapProject(projDir, { skipAgentsScan: true });
    expect(existsSync(join(projDir, 'project-state.md'))).toBe(false);
    expect(existsSync(join(projDir, 'project-state-archive.md'))).toBe(false);
    expect(existsSync(join(projDir, 'agent-state.md'))).toBe(false);
    expect(existsSync(join(projDir, 'working-model.md'))).toBe(false);
  });
});

// ─── AGENTS.md scan tests ───────────────────────────────────

describe('bootstrapProject — AGENTS.md scan', () => {
  afterEach(() => {
    cleanupTestDir();
  });

  test('creates entries from AGENTS.md when present', async () => {
    const projDir = setupTestDir();

    // Create a sample AGENTS.md
    const agentsMd = `# AGENTS.md - Test Project

## Repository Overview

Test Project is a TypeScript library for testing.

### Repository Structure

\`\`\`
src/
  index.ts
  lib/
\`\`\`

## Build/Lint/Test Commands

\`\`\`bash
bun test
bun run build
\`\`\`

## File Conventions

| Extension | Purpose |
|-----------|---------|
| .ts | TypeScript source |
| .test.ts | Test files |
`;

    writeFileSync(join(projDir, 'AGENTS.md'), agentsMd, 'utf-8');

    const result = await bootstrapProject(projDir, {
      projectId: 'agents-test',
    });

    expect(result.entriesCreated).toBeGreaterThanOrEqual(1);
    expect(result.scannedEntryIds.length).toBeGreaterThanOrEqual(1);
  });

  test('creates project overview entry with correct properties', async () => {
    const projDir = setupTestDir();

    writeFileSync(join(projDir, 'AGENTS.md'), `# AGENTS.md - Sample

## Repository Overview

This is a sample project for SAMS testing.
`, 'utf-8');

    const result = await bootstrapProject(projDir, {
      projectId: 'overview-test',
    });

    // Verify entry was created
    expect(result.entriesCreated).toBeGreaterThanOrEqual(1);

    // Check database for the entry
    const db = new Database(result.dbPath, { readonly: true });
    const entry = db.query<{
      type: string;
      injection_priority: string;
      confidence: number;
      foundational: number;
      title: string | null;
    }, []>(
      `SELECT type, injection_priority, confidence, foundational, title
       FROM state_entries WHERE title = 'Project Overview' LIMIT 1`
    ).get();
    db.close();

    expect(entry).toBeTruthy();
    expect(entry!.type).toBe('project_state');
    expect(entry!.injection_priority).toBe('ALWAYS_LOADED');
    expect(entry!.confidence).toBe(0.90);
    expect(entry!.foundational).toBe(1);
  });

  test('creates build commands entry when section found', async () => {
    const projDir = setupTestDir();

    writeFileSync(join(projDir, 'AGENTS.md'), `# Test Project

## Build/Test Commands

Run tests with \`bun test\`. Build with \`bun run build\`.
`, 'utf-8');

    const result = await bootstrapProject(projDir, {
      projectId: 'build-test',
    });

    const db = new Database(result.dbPath, { readonly: true });
    const entry = db.query<{ title: string | null }, []>(
      `SELECT title FROM state_entries WHERE title = 'Build & Test Commands' LIMIT 1`
    ).get();
    db.close();

    expect(entry).toBeTruthy();
  });

  test('T19 (CP-stm-091 C11): each scanned entry and its creation history row carry system attribution; nothing else is journaled', async () => {
    const projDir = setupTestDir();
    writeFileSync(join(projDir, 'AGENTS.md'), `# AGENTS.md - T19\n\n## Repository Overview\n\nT19 overview body.\n\n## Build/Test Commands\n\nRun \`bun test\`.\n`, 'utf-8');
    const result = await bootstrapProject(projDir, { projectId: 't19' });
    expect(result.scannedEntryIds).toHaveLength(2);
    const db = new Database(result.dbPath, { readonly: true });
    try {
      for (const entryId of result.scannedEntryIds) {
        const row = db.query<{ id: number; actor_type: string }, [string]>('SELECT id, actor_type FROM state_entries WHERE entry_id = ?').get(entryId)!;
        expect(row.actor_type).toBe('system');
        const history = db.query<{ field_changed: string; old_value: string | null; actor_type: string }, [number]>(
          'SELECT field_changed, old_value, actor_type FROM state_history WHERE state_entry_id = ? ORDER BY id').all(row.id);
        // One creation row, written as system in the creating transaction: no later correction to journal.
        expect(history).toEqual([{ field_changed: 'content', old_value: null, actor_type: 'system' }]);
      }
    } finally { db.close(); }
  });

  test('T19 negative: a section absent from the scanned file writes no entry and no history', async () => {
    const projDir = setupTestDir();
    writeFileSync(join(projDir, 'AGENTS.md'), `# AGENTS.md - T19\n\n## Repository Overview\n\nOnly an overview.\n`, 'utf-8');
    const result = await bootstrapProject(projDir, { projectId: 't19-neg' });
    const db = new Database(result.dbPath, { readonly: true });
    try {
      expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM state_entries WHERE title = 'Build & Test Commands'").get()!.n).toBe(0);
      expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM state_history').get()!.n).toBe(result.scannedEntryIds.length);
    } finally { db.close(); }
  });

  test('skips AGENTS.md scan when option set', async () => {
    const projDir = setupTestDir();

    writeFileSync(join(projDir, 'AGENTS.md'), `# AGENTS.md\n\n## Overview\n\nContent here.\n`, 'utf-8');

    const result = await bootstrapProject(projDir, {
      projectId: 'skip-test',
      skipAgentsScan: true,
    });

    expect(result.entriesCreated).toBe(0);
    expect(result.scannedEntryIds.length).toBe(0);
  });

  test('handles missing AGENTS.md gracefully', async () => {
    const projDir = setupTestDir();
    // No AGENTS.md created

    const result = await bootstrapProject(projDir, {
      projectId: 'no-agents-test',
    });

    expect(result.entriesCreated).toBe(0);
    expect(result.scannedEntryIds.length).toBe(0);
  });
});

// ─── Federation registration tests ──────────────────────────

describe('bootstrapProject — federation', () => {
  afterEach(() => {
    cleanupTestDir();
  });

  test('registers in federation when workspaceRoot provided', async () => {
    const projDir = setupTestDir();
    const wsRoot = join(TEST_DIR, 'ws-root');
    mkdirSync(wsRoot, { recursive: true });

    const result = await bootstrapProject(projDir, {
      projectId: 'fed-test',
      workspaceRoot: wsRoot,
      skipAgentsScan: true,
    });

    expect(result.federationRegistered).toBe(true);

    // Verify federation DB was created
    expect(existsSync(join(wsRoot, '.sams', 'federation.db'))).toBe(true);
  });

  test('bootstrap succeeds without federation', async () => {
    const projDir = setupTestDir();

    const result = await bootstrapProject(projDir, {
      projectId: 'no-fed-test',
      skipAgentsScan: true,
      // No workspaceRoot, no env SAMS_WORKSPACE_ROOT
      environment: {},
    });

    expect(result.federationRegistered).toBe(false);
    // Bootstrap should still succeed
    expect(result.dbPath).toBeTruthy();
    expect(result.migrationResult.success).toBe(true);
  });
});

