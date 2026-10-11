/**
 * CP-stm-080 Part C audit follow-up (opener inventory) — `scripts/check-contamination.ts --clean`
 * must load sqlite-vec on its writable connection, or its vec0 probe fails, `vecAvailable` reads
 * false, and the contaminated sessions' `vec_session_messages` rows are silently left behind
 * (orphaned: their join rows are deleted) while the script reports success.
 *
 * The original CLI is never run: its OPENCODE_DB literal names the LIVE test-home OpenCode
 * database. Instead the test runs the script's own bytes from an owned copy with exactly two
 * substitutions, both asserted below and reversed to prove nothing else changed:
 *   1. the OPENCODE_DB literal  → an owned fixture OpenCode database;
 *   2. the relative `'../src/core/database.js'` import (present once the fix lands) → a file URL
 *      of the real `src/core/database.ts`, since the copy does not live in `scripts/`.
 * Both databases are owned fixtures inside the supervisor's isolation root.
 */

import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadExtensions, openDatabase } from '../../src/core/database.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { cleanupDb } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const SCRIPT = resolve(import.meta.dir, '../../scripts/check-contamination.ts');
const REAL_DATABASE_MODULE = `file:///${resolve(import.meta.dir, '../../src/core/database.ts').replace(/\\/g, '/')}`;
const OPENCODE_LITERAL = "const OPENCODE_DB = 'C:/ai-work/DTD/test-home/share/opencode/opencode.db';";
const IMPORT_SPECIFIER = "'../src/core/database.js'";

interface Fixture {
  root: string;
  stateDir: string;
  samsPath: string;
  openCodePath: string;
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function vector(seed: number): Float32Array {
  const v = new Float32Array(768);
  v[seed % 768] = 1;
  return v;
}

/** One project of ours plus one foreign session and one session OpenCode no longer has. */
function createFixture(): Fixture {
  const root = createIsolatedTestDir('cp080-contamination-');
  const projectDir = join(root, 'ours');
  const stateDir = join(projectDir, '.state');
  mkdirSync(stateDir, { recursive: true });
  const samsPath = join(stateDir, 'sams.db');

  const sams = openDatabase(samsPath);
  try {
    expect(loadExtensions(sams).vecLoaded).toBe(true);
    expect(initializeProjectDatabase(sams).migrationResult.success).toBe(true);
    applyVecSchema(sams);
    const rows: Array<[number, string, number, 'user' | 'assistant']> = [
      [1, 'ses_ours', 0, 'user'], [2, 'ses_ours', 1, 'assistant'],
      [3, 'ses_foreign', 0, 'user'], [4, 'ses_foreign', 1, 'assistant'],
      [5, 'ses_gone', 0, 'user'],
    ];
    for (const [id, sessionId, messageIndex, role] of rows) {
      sams.prepare(`
        INSERT INTO session_message_embeddings (id, session_id, message_index, role, content_hash, embedding_status)
        VALUES (?, ?, ?, ?, ?, 'complete')
      `).run(id, sessionId, messageIndex, role, `hash-${id}`);
      sams.prepare('INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content) VALUES (?, ?, ?, 0, ?)')
        .run(id, sessionId, `msg-${id}`, `fixture content ${id}`);
      sams.prepare('INSERT INTO vec_session_messages (rowid, content_embedding) VALUES (?, ?)').run(id, vector(id));
    }
  } finally {
    cleanupDb(sams);
  }

  const openCodePath = join(root, 'opencode-fixture.db');
  const openCode = new Database(openCodePath, { create: true });
  try {
    openCode.exec('CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL)');
    openCode.exec('CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL)');
    openCode.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('prj_ours', projectDir);
    openCode.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('prj_other', join(root, 'other'));
    openCode.prepare('INSERT INTO session (id, project_id) VALUES (?, ?)').run('ses_ours', 'prj_ours');
    openCode.prepare('INSERT INTO session (id, project_id) VALUES (?, ?)').run('ses_foreign', 'prj_other');
  } finally {
    cleanupDb(openCode);
  }
  return { root, stateDir, samsPath, openCodePath };
}

/** The script's own bytes with only the two recorded substitutions; proven by reversal. */
function scriptCopy(fixture: Fixture): string {
  const original = readFileSync(SCRIPT, 'utf8');
  expect(occurrences(original, OPENCODE_LITERAL)).toBe(1);
  const imports = occurrences(original, IMPORT_SPECIFIER);
  expect(imports).toBeLessThanOrEqual(1);

  const redirectedLiteral = `const OPENCODE_DB = ${JSON.stringify(fixture.openCodePath.replace(/\\/g, '/'))};`;
  const redirectedImport = JSON.stringify(REAL_DATABASE_MODULE);
  let copy = original.replace(OPENCODE_LITERAL, () => redirectedLiteral);
  if (imports === 1) copy = copy.replace(IMPORT_SPECIFIER, () => redirectedImport);

  // Reversal reproduces the original exactly: these two lines are the only differences.
  let reversed = copy.replace(redirectedLiteral, () => OPENCODE_LITERAL);
  if (imports === 1) reversed = reversed.replace(redirectedImport, () => IMPORT_SPECIFIER);
  expect(reversed).toBe(original);

  const copyPath = join(fixture.root, 'check-contamination.copy.ts');
  writeFileSync(copyPath, copy, 'utf8');
  return copyPath;
}

function rowids(samsPath: string, table: string): number[] {
  const conn = new Database(samsPath);
  try {
    expect(loadExtensions(conn).vecLoaded).toBe(true);
    return (conn.prepare(`SELECT rowid AS id FROM ${table} ORDER BY rowid`).all() as Array<{ id: number }>).map(row => row.id);
  } finally {
    cleanupDb(conn);
  }
}

describe('check-contamination --clean removes the contaminated sessions\' vec0 rows', () => {
  test('the writable connection has vec0: foreign and deleted sessions lose embeddings, FTS AND vectors; ours keeps all three', async () => {
    const fixture = createFixture();
    const copyPath = scriptCopy(fixture);

    const run = Bun.spawnSync([process.execPath, '--no-env-file', copyPath, fixture.stateDir, '--clean'], {
      cwd: fixture.root,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdout = run.stdout.toString();
    expect({ exitCode: run.exitCode, stderr: run.stderr.toString() }).toEqual({ exitCode: 0, stderr: '' });
    expect(stdout).toContain('Contaminated sessions: 2 of 3');

    expect(stdout).toContain('vec0 available: true');
    expect(stdout).toContain('Deleted: 3 embeddings, 3 FTS, 3 vec rows');
    expect(rowids(fixture.samsPath, 'vec_session_messages')).toEqual([1, 2]);
    expect(rowids(fixture.samsPath, 'session_content_fts')).toEqual([1, 2]);
    expect(rowids(fixture.samsPath, 'session_message_embeddings')).toEqual([1, 2]);
  });
});
