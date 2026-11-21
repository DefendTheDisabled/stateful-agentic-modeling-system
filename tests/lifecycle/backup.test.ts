/**
 * Tests for Module 7 — Database Backup & Recovery (§9.9, CP-027)
 *
 * Tests:
 * - shouldBootstrapBackup: detects first-backup-needed condition
 * - performBackup: creates backup, drops generated tables, resets embedding_status
 * - performBackup: skips when no changes (change counter check)
 * - performBackup: duplicate guard (same session)
 * - enforceRotation: deletes oldest when exceeding maxCount
 * - checkCalendarCeiling: triggers when max age exceeded + changes exist
 * - checkCalendarCeiling: skips when no changes
 * - incrementPrimarySessionCounter: increments correctly
 * - checkAndRunBackup: triggers on correct modulo
 * - backup_change_counter: integration with write pipeline
 *
 * Note: Backup uses real files (VACUUM INTO doesn't work on :memory:).
 * Tests use temporary directories with on-disk databases.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, existsSync, readdirSync, mkdirSync, writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as zlib from 'node:zlib';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { ENTRY_TYPES } from '../../src/types.js';
import { loadExtensions } from '../../src/core/database.js';
import {
  shouldBootstrapBackup,
  performBackup,
  enforceRotation,
  checkCalendarCeiling,
  checkAndRunBackup,
  incrementPrimarySessionCounter,
  getDefaultBackupConfig,
} from '../../src/lifecycle/backup.js';
import type { BackupConfig } from '../../src/lifecycle/backup.js';

// ─── Test Helpers ───────────────────────────────────────────

let tempDir: string;
let db: Database;
let vecAvailable: boolean;
let config: BackupConfig;

/** Create an on-disk test database with SAMS schema */
function createOnDiskTestDb(dir: string): { db: Database; vecAvailable: boolean } {
  const stateDir = join(dir, '.state');
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true });
  }
  const dbPath = join(stateDir, 'sams.db');
  const db = new Database(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA trusted_schema = OFF');
  applySchema(db);

  let vecAvailable = false;
  try {
    const result = loadExtensions(db);
    vecAvailable = result.vecLoaded;
  } catch { /* vec0 not available */ }

  return { db, vecAvailable };
}

/** Seed required project_meta keys */
function seedProjectMeta(db: Database): void {
  const meta: [string, string][] = [
    ['project_id', 'test-project'],
    ['project_name', 'Test Project'],
    ['schema_version', '1'],
    ['session_counter', '25'],
    ['entry_sequence', '100'],
    ['hook_enabled', 'true'],
    ['backup_change_counter', '0'],
    ['backup_count', '0'],
    ['primary_session_counter', '0'],
  ];

  const stmt = db.prepare(
    'INSERT OR IGNORE INTO project_meta (key, value, modified_at) VALUES (?, ?, datetime(\'now\'))'
  );
  for (const [key, value] of meta) {
    stmt.run(key, value);
  }
}

/** Seed a minimal state entry */
function seedStateEntry(db: Database, entryId: string = 'test-project:1'): void {
  db.prepare(`
    INSERT INTO state_entries (
      entry_id, type, title, content, section,
      epistemic_status, confidence, actor_type, actor_id,
      created_session_index, access_count, retrieval_strength,
      negative_feedback_count, created_at, modified_at, embedding_status
    ) VALUES (
      ?, 'observation', 'Test Entry', 'Test content for backup testing', 'test',
      'asserted', 0.8, 'agent', 'test',
      1, 0, 1.0,
      0, datetime('now'), datetime('now'), 'pending'
    )
  `).run(entryId);
}

/** Simulate a state change by incrementing the backup_change_counter */
function simulateChange(db: Database, count: number = 1): void {
  for (let i = 0; i < count; i++) {
    db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'backup_change_counter'");
  }
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'sams-backup-test-'));
  const result = createOnDiskTestDb(tempDir);
  db = result.db;
  vecAvailable = result.vecAvailable;
  seedProjectMeta(db);
  config = getDefaultBackupConfig();
});

afterEach(() => {
  try { db.close(); } catch { /* ignore */ }
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ─── shouldBootstrapBackup ──────────────────────────────────

describe('shouldBootstrapBackup', () => {
  test('returns true when entries exist but no backup', () => {
    seedStateEntry(db);
    expect(shouldBootstrapBackup(db)).toBe(true);
  });

  test('returns false when no entries exist', () => {
    expect(shouldBootstrapBackup(db)).toBe(false);
  });

  test('returns false when backup already exists', () => {
    seedStateEntry(db);
    db.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('last_backup_at', datetime('now'), datetime('now'))"
    ).run();
    expect(shouldBootstrapBackup(db)).toBe(false);
  });
});

// ─── performBackup ──────────────────────────────────────────

describe('performBackup', () => {
  test('creates backup file when changes exist', async () => {
    seedStateEntry(db);
    simulateChange(db);

    const result = await performBackup(db, 25, config, tempDir, vecAvailable);

    expect(result).not.toBeNull();
    expect(result!.sessionIndex).toBe(25);
    expect(result!.sizeBytes).toBeGreaterThan(0);
    expect(existsSync(result!.path)).toBe(true);

    // Verify filename pattern (CP-027 Rev 5: .db.br Brotli compressed)
    const filename = result!.path.split(/[\\/]/).pop()!;
    // Release item D, K-01: the UTC time leads, so names order backups by when they were made.
    expect(filename).toMatch(/^sams-backup-\d{8}T\d{9}Z-s25-[a-z0-9]+\.db\.br$/);
  });

  test('skips when no changes since last backup', async () => {
    seedStateEntry(db);
    // Don't simulate any changes — counter stays at 0

    const result = await performBackup(db, 25, config, tempDir, vecAvailable);
    expect(result).toBeNull();
  });

  test('skips when already backed up this session (duplicate guard)', async () => {
    seedStateEntry(db);
    simulateChange(db);

    // First backup succeeds
    const result1 = await performBackup(db, 25, config, tempDir, vecAvailable);
    expect(result1).not.toBeNull();

    // Simulate more changes
    simulateChange(db);

    // Second backup for same session is blocked
    const result2 = await performBackup(db, 25, config, tempDir, vecAvailable);
    expect(result2).toBeNull();
  });

  test('backup DB has embedding_status reset to pending', async () => {
    seedStateEntry(db);
    // Set embedding_status to 'complete'
    db.exec("UPDATE state_entries SET embedding_status = 'complete'");
    simulateChange(db);

    const result = await performBackup(db, 25, config, tempDir, vecAvailable);
    expect(result).not.toBeNull();

    // CP-027 Rev 5: Decompress .db.br before opening as SQLite
    const compressed = readFileSync(result!.path);
    const decompressed = zlib.brotliDecompressSync(compressed);
    const decompPath = join(tempDir, 'verify-embedding-status.db');
    writeFileSync(decompPath, decompressed);

    const backupDb = new Database(decompPath, { readonly: true });
    try {
      const row = backupDb.query<{ status: string }, []>(
        "SELECT embedding_status as status FROM state_entries WHERE invalid_at IS NULL LIMIT 1"
      ).get();
      expect(row?.status).toBe('pending');
    } finally {
      backupDb.close();
    }
  });

  test('CP-stm-082 T5: all copy statuses reset regardless of type or validity; unique state and source vectors survive', async () => {
    expect(vecAvailable).toBe(true);
    applyVecSchema(db);
    const states = ['pending', 'in_progress', 'complete', 'failed'] as const;
    for (const type of [...ENTRY_TYPES, 'context_consolidated']) {
      for (const validity of ['current', 'invalidated'] as const) {
        for (const status of states) {
          const entryId = `cp082-${type}-${validity}-${status}`;
          seedStateEntry(db, entryId);
          db.prepare('UPDATE state_entries SET type = ?, embedding_status = ?, invalid_at = ? WHERE entry_id = ?')
            .run(type, status, validity === 'current' ? null : '2026-09-01 00:00:00', entryId);
        }
      }
    }
    const vector = new Float32Array(768); vector[0] = 1;
    const invalidId = (db.prepare("SELECT id FROM state_entries WHERE entry_id = 'cp082-observation-invalidated-complete'").get() as { id: number }).id;
    db.prepare('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(invalidId, vector);
    db.prepare("INSERT INTO vector_attribution(vec_table, vec_rowid, execution_binding, embedding_path) VALUES ('vec_state_entries', ?, 'cpu/q8', 'scalar')").run(invalidId);
    db.prepare("INSERT INTO state_history(state_entry_id, sequence_number, field_changed, old_value, new_value, change_reason, actor_type, actor_id) VALUES (?, 1, 'content', 'prior text', 'Test content for backup testing', 'cp082 preserved history', 'agent', 'cp082-test')").run(invalidId);
    db.prepare("INSERT INTO write_audit_log(action, target_state_entry_id, proposed_content, decision_reason, actor_type, actor_id) VALUES ('CREATE', ?, 'Test content for backup testing', 'cp082 preserved audit', 'agent', 'cp082-test')").run(invalidId);
    db.prepare("INSERT INTO state_lineage(synthesized_state_entry_id, source_state_entry_id, contribution_type) VALUES (?, ?, 'supporting')").run(invalidId, invalidId);
    const uniqueTables = ['state_history', 'write_audit_log', 'state_lineage'] as const;
    const uniqueRows = new Map(uniqueTables.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()]));
    const sourceRows = db.query<Record<string, unknown>, []>('SELECT * FROM state_entries ORDER BY id').all();
    const sourceVectors = db.prepare('SELECT rowid, content_embedding FROM vec_state_entries ORDER BY rowid').all();
    simulateChange(db);
    const result = await performBackup(db, 25, config, tempDir, true);
    expect(result).not.toBeNull();
    expect(db.prepare('SELECT * FROM state_entries ORDER BY id').all()).toEqual(sourceRows);
    expect(db.prepare('SELECT rowid, content_embedding FROM vec_state_entries ORDER BY rowid').all()).toEqual(sourceVectors);
    for (const table of uniqueTables) expect(db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()).toEqual(uniqueRows.get(table)!);
    const copyPath = join(tempDir, 'cp082-backup-boundary.db');
    writeFileSync(copyPath, zlib.brotliDecompressSync(readFileSync(result!.path)));
    const copy = new Database(copyPath, { readonly: true });
    try {
      expect(sourceRows).toHaveLength((ENTRY_TYPES.length + 1) * 2 * states.length);
      expect(copy.prepare('SELECT * FROM state_entries ORDER BY id').all())
        .toEqual(sourceRows.map(row => ({ ...row, embedding_status: 'pending' })));
      for (const type of [...ENTRY_TYPES, 'context_consolidated']) {
        for (const validity of ['current', 'invalidated'] as const) {
          for (const status of states) {
            expect(copy.prepare('SELECT type, content, embedding_status FROM state_entries WHERE entry_id = ?').get(`cp082-${type}-${validity}-${status}`))
              .toEqual({ type, content: 'Test content for backup testing', embedding_status: 'pending' });
          }
        }
      }
      expect(copy.prepare(`SELECT COUNT(*) AS n FROM state_entries
        WHERE embedding_status = 'pending' AND invalid_at IS NULL
          AND type IN (${ENTRY_TYPES.map(type => `'${type}'`).join(', ')})`).get())
        .toEqual({ n: ENTRY_TYPES.length * states.length });
      const tables = (copy.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(row => row.name);
      for (const absent of ['vec_state_entries', 'vec_project_files', 'vec_session_messages', 'project_files', 'project_file_manifest', 'session_message_embeddings']) expect(tables).not.toContain(absent);
      for (const unique of ['state_entries', 'state_entries_fts', 'state_history', 'write_audit_log', 'state_lineage']) expect(tables).toContain(unique);
      for (const table of uniqueTables) expect(copy.prepare(`SELECT * FROM ${table} ORDER BY id`).all()).toEqual(uniqueRows.get(table)!);
      expect(copy.prepare('SELECT COUNT(*) AS n FROM vector_attribution').get()).toEqual({ n: 0 });
      expect((copy.prepare("SELECT COUNT(*) AS n FROM state_entries_fts WHERE state_entries_fts MATCH 'backup'").get() as { n: number }).n).toBe(sourceRows.length);
    } finally { copy.close(); }
  });

  test('backup DB does NOT contain session/file index tables', async () => {
    seedStateEntry(db);
    simulateChange(db);

    const result = await performBackup(db, 25, config, tempDir, vecAvailable);
    expect(result).not.toBeNull();

    // CP-027 Rev 5: Decompress .db.br before opening as SQLite
    const compressed = readFileSync(result!.path);
    const decompressed = zlib.brotliDecompressSync(compressed);
    const decompPath = join(tempDir, 'verify-tables.db');
    writeFileSync(decompPath, decompressed);

    const backupDb = new Database(decompPath, { readonly: true });
    try {
      // These tables should NOT exist in the backup
      const tables = backupDb.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table'"
      ).all().map(r => r.name);

      expect(tables).not.toContain('session_message_embeddings');
      expect(tables).not.toContain('project_file_manifest');
      expect(tables).not.toContain('project_files');

      // But state_entries SHOULD exist
      expect(tables).toContain('state_entries');
      expect(tables).toContain('project_meta');
    } finally {
      backupDb.close();
    }
  });

  test('updates project_meta after successful backup', async () => {
    seedStateEntry(db);
    simulateChange(db, 5);

    await performBackup(db, 42, config, tempDir, vecAvailable);

    const lastBackupAt = db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'last_backup_at'"
    ).get();
    expect(lastBackupAt?.value).toBeTruthy();

    const lastBackupSession = db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'last_backup_session_index'"
    ).get();
    expect(lastBackupSession?.value).toBe('42');

    const backupCount = db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'backup_count'"
    ).get();
    expect(backupCount?.value).toBe('1');

    const lastChangeCounter = db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'last_backup_change_counter'"
    ).get();
    expect(lastChangeCounter?.value).toBe('5');
  });
});

// ─── enforceRotation ────────────────────────────────────────

describe('enforceRotation', () => {
  test('deletes oldest when exceeding maxCount', async () => {
    const backupDir = join(tempDir, '.state', 'backups');
    mkdirSync(backupDir, { recursive: true });

    // Create 12 backup files (exceeds default maxCount of 10) — .db.br extension per CP-027 Rev 5
    for (let i = 1; i <= 12; i++) {
      const padded = String(i).padStart(6, '0');
      writeFileSync(join(backupDir, `sams-backup-${padded}-20260401.db.br`), 'test');
    }

    const deleted = await enforceRotation(backupDir, 10);

    expect(deleted.length).toBe(2);
    expect(deleted).toContain('sams-backup-000001-20260401.db.br');
    expect(deleted).toContain('sams-backup-000002-20260401.db.br');

    // Remaining files
    const remaining = readdirSync(backupDir).filter(f => f.startsWith('sams-backup-'));
    expect(remaining.length).toBe(10);
  });

  test('does nothing when within maxCount', async () => {
    const backupDir = join(tempDir, '.state', 'backups');
    mkdirSync(backupDir, { recursive: true });

    // Create 5 backup files (under default maxCount of 10)
    for (let i = 1; i <= 5; i++) {
      const padded = String(i).padStart(6, '0');
      writeFileSync(join(backupDir, `sams-backup-${padded}-20260401.db.br`), 'test');
    }

    const deleted = await enforceRotation(backupDir, 10);
    expect(deleted.length).toBe(0);
  });

  test('handles non-existent directory', async () => {
    const deleted = await enforceRotation(join(tempDir, 'nonexistent'), 10);
    expect(deleted.length).toBe(0);
  });
});

// ─── checkCalendarCeiling ───────────────────────────────────

describe('checkCalendarCeiling', () => {
  test('triggers when max age exceeded and changes exist', async () => {
    seedStateEntry(db);
    simulateChange(db);

    // Set last backup to 10 days ago (exceeds 7-day ceiling)
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('last_backup_at', ?, datetime('now'))"
    ).run(tenDaysAgo);
    db.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('last_backup_session_index', '10', datetime('now'))"
    ).run();
    db.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('last_backup_change_counter', '0', datetime('now'))"
    ).run();

    const result = await checkCalendarCeiling(db, 30, config, tempDir, vecAvailable);
    expect(result).not.toBeNull();
    expect(result!.sessionIndex).toBe(30);
  });

  test('skips when no changes since last backup', async () => {
    seedStateEntry(db);
    // No changes simulated — counter stays at 0

    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('last_backup_at', ?, datetime('now'))"
    ).run(tenDaysAgo);
    db.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('last_backup_change_counter', '0', datetime('now'))"
    ).run();

    const result = await checkCalendarCeiling(db, 30, config, tempDir, vecAvailable);
    expect(result).toBeNull();
  });

  test('skips when within age ceiling', async () => {
    seedStateEntry(db);
    simulateChange(db);

    // Set last backup to 2 days ago (within 7-day ceiling)
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(
      "INSERT OR REPLACE INTO project_meta (key, value, modified_at) VALUES ('last_backup_at', ?, datetime('now'))"
    ).run(twoDaysAgo);

    const result = await checkCalendarCeiling(db, 30, config, tempDir, vecAvailable);
    expect(result).toBeNull();
  });

  test('returns null when no backup ever taken (bootstrap handles this)', async () => {
    // No last_backup_at key → let bootstrap handle it
    const result = await checkCalendarCeiling(db, 30, config, tempDir, vecAvailable);
    expect(result).toBeNull();
  });
});

// ─── incrementPrimarySessionCounter ─────────────────────────

describe('incrementPrimarySessionCounter', () => {
  test('increments from 0 to 1', () => {
    const result = incrementPrimarySessionCounter(db);
    expect(result).toBe(1);

    const row = db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'primary_session_counter'"
    ).get();
    expect(row?.value).toBe('1');
  });

  test('increments sequentially', () => {
    expect(incrementPrimarySessionCounter(db)).toBe(1);
    expect(incrementPrimarySessionCounter(db)).toBe(2);
    expect(incrementPrimarySessionCounter(db)).toBe(3);
  });

  test('handles missing key gracefully', () => {
    // Delete the key
    db.exec("DELETE FROM project_meta WHERE key = 'primary_session_counter'");

    const result = incrementPrimarySessionCounter(db);
    expect(result).toBe(1);
  });
});

// ─── checkAndRunBackup ──────────────────────────────────────

describe('checkAndRunBackup', () => {
  test('triggers on correct modulo (every 5th session)', async () => {
    seedStateEntry(db);
    simulateChange(db);

    // primarySessionCounter = 5 → modulo triggers (5 % 5 === 0)
    const result = await checkAndRunBackup(db, 25, 5, config, tempDir, vecAvailable);
    expect(result).not.toBeNull();
  });

  test('triggers on modulo 10', async () => {
    seedStateEntry(db);
    simulateChange(db);

    const result = await checkAndRunBackup(db, 30, 10, config, tempDir, vecAvailable);
    expect(result).not.toBeNull();
  });

  test('skips on non-modulo session', async () => {
    seedStateEntry(db);
    simulateChange(db);

    // primarySessionCounter = 3 → not a multiple of 5
    const result = await checkAndRunBackup(db, 25, 3, config, tempDir, vecAvailable);
    expect(result).toBeNull();
  });

  test('triggers on modulo 0 (initial counter matches interval)', async () => {
    seedStateEntry(db);
    simulateChange(db);

    // primarySessionCounter = 0 → 0 % 5 === 0, should trigger
    const result = await checkAndRunBackup(db, 1, 0, config, tempDir, vecAvailable);
    // Actually 0 % 5 === 0, so this DOES trigger — which is intentional
    // (bootstrap handles the first backup separately; modulo at 0 is just a no-op if
    //  bootstrap already ran the same session. The duplicate guard prevents double backup.)
    expect(result).not.toBeNull();
  });
});

// ─── backup_change_counter integration ──────────────────────

describe('backup_change_counter integration', () => {
  test('counter increments on direct SQL update', () => {
    // Simulate what write/pipeline.ts does
    db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'");

    const row = db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'backup_change_counter'"
    ).get();
    expect(row?.value).toBe('1');

    // Increment again
    db.exec("UPDATE project_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), modified_at = datetime('now') WHERE key = 'backup_change_counter'");

    const row2 = db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'backup_change_counter'"
    ).get();
    expect(row2?.value).toBe('2');
  });

  test('multiple increments tracked correctly', () => {
    simulateChange(db, 10);

    const row = db.query<{ value: string }, []>(
      "SELECT value FROM project_meta WHERE key = 'backup_change_counter'"
    ).get();
    expect(row?.value).toBe('10');
  });
});

// ─── Brotli compression (CP-027 Rev 5) ─────────────────────

describe('Brotli compression', () => {
  test('creates .db.br compressed backup (roundtrip)', async () => {
    seedStateEntry(db);
    simulateChange(db);

    const result = await performBackup(db, 25, config, tempDir, vecAvailable);
    expect(result).not.toBeNull();

    // Verify .db.br file exists
    expect(result!.path.endsWith('.db.br')).toBe(true);
    expect(existsSync(result!.path)).toBe(true);

    // Decompress and verify roundtrip integrity
    const compressed = readFileSync(result!.path);
    const decompressed = zlib.brotliDecompressSync(compressed);

    // Write decompressed to temp file and verify as SQLite
    const verifyPath = join(tempDir, 'verify-roundtrip.db');
    writeFileSync(verifyPath, decompressed);

    const verifyDb = new Database(verifyPath, { readonly: true });
    try {
      // PRAGMA integrity_check on decompressed DB
      const check = verifyDb.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get();
      expect(check?.integrity_check).toBe('ok');

      // Verify state_entries present
      const entries = verifyDb.query<{ c: number }, []>(
        'SELECT COUNT(*) as c FROM state_entries'
      ).get();
      expect(entries!.c).toBeGreaterThan(0);

      // Verify session_message_embeddings NOT present (excluded from backup)
      const tables = verifyDb.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table'"
      ).all().map(r => r.name);
      expect(tables).not.toContain('session_message_embeddings');
      expect(tables).toContain('state_entries');
      expect(tables).toContain('project_meta');
    } finally {
      verifyDb.close();
    }
  });

  test('falls back to uncompressed .db when exceeding brotliMaxSize', async () => {
    seedStateEntry(db);
    simulateChange(db);

    // Override brotliMaxSize to 1 byte to force the size guard
    const smallMaxConfig = { ...config, brotliMaxSize: 1 };

    const result = await performBackup(db, 25, smallMaxConfig, tempDir, vecAvailable);
    expect(result).not.toBeNull();

    // Should be uncompressed .db, not .db.br
    expect(result!.path.endsWith('.db')).toBe(true);
    expect(result!.path.endsWith('.db.br')).toBe(false);
    expect(existsSync(result!.path)).toBe(true);

    // Verify it's a valid SQLite database (not Brotli compressed)
    const backupDb = new Database(result!.path, { readonly: true });
    try {
      const check = backupDb.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get();
      expect(check?.integrity_check).toBe('ok');
    } finally {
      backupDb.close();
    }
  });

  test('cleans up stale temp files from prior failed attempts', async () => {
    seedStateEntry(db);
    simulateChange(db);

    const backupDir = join(tempDir, '.state', 'backups');
    mkdirSync(backupDir, { recursive: true });

    // Release item D, K-01: each backup's name is new (its time and a random part), so a failed attempt's temps
    // never share the next attempt's name. The aged-temp sweep removes them once they are a day old.
    const failedJob = 'priorjob';
    const backupPath = join(backupDir, 'sams-backup-20260101T000000000Z-s25-abc123.db');
    const staleTmp = `${backupPath}.${failedJob}.tmp`;
    const staleBrTmp = `${backupPath}.br.${failedJob}.tmp`;

    writeFileSync(staleTmp, 'stale raw temp');
    writeFileSync(staleBrTmp, 'stale compressed temp');
    const dayAndAHourAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const path of [staleTmp, staleBrTmp]) utimesSync(path, dayAndAHourAgo, dayAndAHourAgo);

    const result = await performBackup(db, 25, config, tempDir, vecAvailable);
    expect(result).not.toBeNull();

    // Both stale temps should be cleaned up
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(staleBrTmp)).toBe(false);
  });
  test('rotation handles mixed .db.br and legacy .db files', async () => {
    const backupDir = join(tempDir, '.state', 'backups');
    mkdirSync(backupDir, { recursive: true });

    // Create a mix of legacy .db and new .db.br files
    for (let i = 1; i <= 6; i++) {
      const padded = String(i).padStart(6, '0');
      writeFileSync(join(backupDir, `sams-backup-${padded}-20260401.db`), 'legacy');
    }
    for (let i = 7; i <= 12; i++) {
      const padded = String(i).padStart(6, '0');
      writeFileSync(join(backupDir, `sams-backup-${padded}-20260402.db.br`), 'compressed');
    }

    // 12 total files, maxCount 10 → should delete 2 oldest (both .db)
    const deleted = await enforceRotation(backupDir, 10);
    expect(deleted.length).toBe(2);
    expect(deleted).toContain('sams-backup-000001-20260401.db');
    expect(deleted).toContain('sams-backup-000002-20260401.db');
  });
});

// ─── End-to-end backup lifecycle ────────────────────────────

describe('backup lifecycle', () => {
  test('full cycle: create, detect no-changes, create again after changes', async () => {
    seedStateEntry(db);
    simulateChange(db, 3);

    // First backup succeeds
    const result1 = await performBackup(db, 10, config, tempDir, vecAvailable);
    expect(result1).not.toBeNull();

    // No changes — backup skipped
    const result2 = await performBackup(db, 20, config, tempDir, vecAvailable);
    expect(result2).toBeNull();

    // New changes
    simulateChange(db, 2);

    // New backup succeeds
    const result3 = await performBackup(db, 30, config, tempDir, vecAvailable);
    expect(result3).not.toBeNull();

    // Verify backup dir has 2 files (CP-027 Rev 5: .db.br extension)
    const backupDir = join(tempDir, '.state', 'backups');
    const backupFiles = readdirSync(backupDir).filter(f => f.startsWith('sams-backup-') && f.endsWith('.db.br'));
    expect(backupFiles.length).toBe(2);
  });

  test('rotation works with performBackup', async () => {
    seedStateEntry(db);

    // Create 12 backups (exceeds default maxCount of 10)
    for (let i = 1; i <= 12; i++) {
      simulateChange(db);
      // Reset the last_backup_session_index to allow backup for each session
      db.prepare(
        "UPDATE project_meta SET value = ? WHERE key = 'last_backup_session_index'"
      ).run(String(i - 1)); // Set to previous session to allow current

      await performBackup(db, i, config, tempDir, vecAvailable);
    }

    const backupDir = join(tempDir, '.state', 'backups');
    const backupFiles = readdirSync(backupDir).filter(f => f.startsWith('sams-backup-') && (f.endsWith('.db.br') || f.endsWith('.db')));
    expect(backupFiles.length).toBe(10);
  });
});
