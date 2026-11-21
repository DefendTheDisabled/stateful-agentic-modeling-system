/**
 * Tests — Write Path Tools (§4.1)
 * writeEntry, updateEntry, supersedeEntry, mergeEntries
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { ProvenanceMockEmbeddingProvider as MockEmbeddingProvider, createWriterTestDb as createTestDb } from '../fixtures/cp106-writer-fixture.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import { formatInjection } from '../../src/injection/formatting.js';
import { parseMigrationSource } from '../../src/write/migration-source.js';
import { applySchema } from '../../src/core/schema.js';
import {
  closeCachedTargetDbs,
  openFederation,
  registerProject,
} from '../../src/core/federation.js';
import type { EntryType, InjectionState, MigrationSource, SessionContext } from '../../src/types.js';
import { stampAsWriteTarget } from '../fixtures/migration-receipt.js';

let db: Database;
let vecAvailable: boolean;
let provider: MockEmbeddingProvider;

beforeEach(() => {
  const result = createTestDb();
  db = result.db;
  vecAvailable = result.vecAvailable;
  seedProjectMeta(db);
  provider = new MockEmbeddingProvider();
});

afterEach(() => {
  try { db.close(); } catch {}
});

// ─── writeEntry ─────────────────────────────────────────────

const VALID_MIGRATION_SOURCE: MigrationSource = {
  file_path: 'state/project-state.md',
  heading_path: ['Working Model', 'Current'],
  line_range: [12, 24],
  migrated_at: '2026-07-18T13:00:00-06:00',
  migration_run_id: '123e4567-e89b-42d3-a456-426614174000',
};

function migrationSource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...VALID_MIGRATION_SOURCE,
    heading_path: [...VALID_MIGRATION_SOURCE.heading_path],
    line_range: [...VALID_MIGRATION_SOURCE.line_range],
    ...overrides,
  };
}

function testSessionContext(): SessionContext {
  return {
    session_id: 'ses_cp065_executor',
    project_path: '/source-project',
    session_index: 7,
    session_injected: true,
    agent_name: 'state-manager',
    entries_created: 0,
    entries_modified: 0,
    entries_accessed: 0,
    queries_executed: 0,
    entries_loaded: 0,
    context_peak_pct: null,
    last_activity_at: '2026-07-18T13:00:00-06:00',
    recent_term_windows: new Map(),
    recentTurns: [],
    last_critical_check_at: null,
    message_count: 1,
  };
}

describe('parseMigrationSource closed boundary', () => {
  test('accepts absent input and returns a fresh canonical object for valid offset input', () => {
    expect(parseMigrationSource(undefined)).toBeUndefined();

    const raw = Object.assign(Object.create(null), migrationSource());
    const parsed = parseMigrationSource(raw)!;
    expect(parsed).toEqual(VALID_MIGRATION_SOURCE);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.keys(parsed)).toEqual([
      'file_path',
      'heading_path',
      'line_range',
      'migrated_at',
      'migration_run_id',
    ]);
    expect(parsed).not.toBe(raw);
    expect(parsed.heading_path).not.toBe(raw.heading_path);
    expect(parsed.line_range).not.toBe(raw.line_range);
  });

  test('accepts an empty preamble heading path and RFC 3339 Z timestamp', () => {
    const parsed = parseMigrationSource(migrationSource({
      heading_path: [],
      line_range: [1, 3],
      migrated_at: '2026-07-18T19:00:00Z',
    }));
    expect(parsed?.heading_path).toEqual([]);
    expect(parsed?.migrated_at).toBe('2026-07-18T19:00:00Z');
  });

  test('rejects null, scalar, array, and custom-prototype containers', () => {
    for (const value of [null, 'text', 1, true, [], new Date()]) {
      expect(() => parseMigrationSource(value)).toThrow(/migration_source/);
    }
    const custom = Object.create({ inherited: true });
    Object.assign(custom, migrationSource());
    expect(() => parseMigrationSource(custom)).toThrow(/plain object/);
  });

  test('rejects every missing required field with an actionable field path', () => {
    for (const field of Object.keys(VALID_MIGRATION_SOURCE)) {
      const value = migrationSource();
      delete value[field];
      try {
        parseMigrationSource(value);
        throw new Error(`expected missing ${field} to fail`);
      } catch (error: any) {
        expect(error.name).toBe('ValidationError');
        expect(error.field).toBe(`migration_source.${field}`);
      }
    }
  });

  test('rejects string keys beyond the closed five-field contract and symbol keys', () => {
    expect(() => parseMigrationSource(migrationSource({ extra: 'no' }))).toThrow(/migration_source\.extra/);
    const withSymbol = migrationSource();
    Object.defineProperty(withSymbol, Symbol('extra'), { value: 'no', enumerable: true });
    expect(() => parseMigrationSource(withSymbol)).toThrow(/symbol/);
  });

  test('rejects accessor fields without invoking them', () => {
    const raw = migrationSource();
    let getterInvoked = false;
    Object.defineProperty(raw, 'file_path', {
      enumerable: true,
      get() {
        getterInvoked = true;
        return 'state/project-state.md';
      },
    });
    expect(() => parseMigrationSource(raw)).toThrow(/data property/);
    expect(getterInvoked).toBe(false);
  });

  test('rejects empty or boundary-whitespace file paths and heading items', () => {
    for (const file_path of ['', '   ', ' state.md', 'state.md ']) {
      expect(() => parseMigrationSource(migrationSource({ file_path }))).toThrow(/file_path/);
    }
    for (const heading_path of [[''], ['   '], [' Heading'], ['Heading '], ['ok', 2]]) {
      expect(() => parseMigrationSource(migrationSource({ heading_path }))).toThrow(/heading_path/);
    }
  });

  test('rejects non-array heading_path values', () => {
    for (const heading_path of [null, 'Heading', {}, 7]) {
      expect(() => parseMigrationSource(migrationSource({ heading_path }))).toThrow(/heading_path/);
    }
  });

  test('rejects malformed line ranges, unsafe endpoints, and reversed ranges', () => {
    for (const line_range of [
      null,
      '1-2',
      [1],
      [1, 2, 3],
      [0, 1],
      [-1, 1],
      [1.5, 2],
      [1, Number.MAX_SAFE_INTEGER + 1],
      [3, 2],
    ]) {
      expect(() => parseMigrationSource(migrationSource({ line_range }))).toThrow(/line_range/);
    }
  });

  test('rejects invalid, impossible, and zone-free migrated_at values', () => {
    for (const migrated_at of [
      '',
      '2026-07-18',
      '2026-07-18T19:00:00',
      '2026-02-30T19:00:00Z',
      '2026-07-18T25:00:00Z',
      'not-a-date',
    ]) {
      expect(() => parseMigrationSource(migrationSource({ migrated_at }))).toThrow(/migrated_at/);
    }
  });

  test('rejects non-canonical migration UUIDs', () => {
    for (const migration_run_id of [
      '',
      'run-1',
      '123e4567e89b42d3a456426614174000',
      '123e4567-e89b-02d3-a456-426614174000',
      '123e4567-e89b-42d3-c456-426614174000',
    ]) {
      expect(() => parseMigrationSource(migrationSource({ migration_run_id }))).toThrow(/migration_run_id/);
    }
  });
});

describe('writeEntry', () => {
  test('wraps processWritePipeline — creates entry', async () => {
    const result = await writeEntry(db, {
      type: 'observation',
      content: 'A new observation.',
    }, provider);

    expect(result.action).toBe('CREATE');
    expect(result.entry_id).toBeTruthy();
  });

  test('rejects malformed migration_source before touching database or target routing', async () => {
    let databaseTouched = false;
    const poisonDb = new Proxy({} as Database, {
      get() {
        databaseTouched = true;
        throw new Error('database touched');
      },
    });

    await expect(writeEntry(poisonDb, {
      type: 'observation',
      content: 'Must fail at the closed migration boundary.',
      target_project: 'unreachable-target',
      migration_source: { file_path: 'missing-fields.md' } as any,
    }, null, testSessionContext(), poisonDb, 'source-project')).rejects.toThrow(/migration_source\.heading_path/);
    expect(databaseTouched).toBe(false);
  });

  test('passes only the sanitized fresh migration object into the CREATE pipeline', async () => {
    provider.setDelay(20);
    const raw = Object.assign(Object.create(null), migrationSource());
    const pending = writeEntry(db, {
      type: 'observation',
      content: 'Sanitized provenance reaches the ordinary write pipeline.',
      migration_source: raw as MigrationSource,
      skip_audn: true,
    }, provider);
    (raw.heading_path as unknown[]).push('mutated-after-parse');
    (raw.line_range as number[])[0] = 999;
    const result = await pending;

    const row = db.query<{ metadata: string }, [string]>(
      `SELECT metadata FROM state_entries WHERE entry_id = ?`,
    ).get(result.entry_id)!;
    expect(JSON.parse(row.metadata).migration_source).toEqual(VALID_MIGRATION_SOURCE);
  });

  test('local writes ignore the hidden routing carrier, including malformed nested provenance', async () => {
    const result = await writeEntry(db, {
      type: 'observation',
      content: 'A local caller cannot inject private routing metadata.',
      tags: ['boundary'],
      skip_audn: true,
      _crossProjectMetadata: {
        source_project_id: 'spoofed-project',
        source_executor_session_id: 'spoofed-session',
        source_session_index: 999,
        cross_project: true,
        injected: 'spoofed',
        migration_source: { file_path: 'malformed-hidden-provenance.md' },
      },
    } as any, provider);

    const row = db.query<{ metadata: string }, [string]>(
      `SELECT metadata FROM state_entries WHERE entry_id = ?`,
    ).get(result.entry_id)!;
    expect(JSON.parse(row.metadata)).toEqual({
      tags_source: 'agent',
      compact_summary_source: 'content_passthrough',
    });
  });

  test('hidden routing carrier cannot overwrite validated canonical provenance or system metadata', async () => {
    const result = await writeEntry(db, {
      type: 'observation',
      content: 'Canonical provenance survives an attempted hidden overwrite.',
      tags: ['boundary'],
      migration_source: migrationSource() as unknown as MigrationSource,
      skip_audn: true,
      _crossProjectMetadata: {
        migration_source: { file_path: 'malformed-overwrite.md' },
        tags_source: 'spoofed',
        compact_summary_source: 'spoofed',
      },
    } as any, provider);

    const row = db.query<{ metadata: string }, [string]>(
      `SELECT metadata FROM state_entries WHERE entry_id = ?`,
    ).get(result.entry_id)!;
    expect(JSON.parse(row.metadata)).toEqual({
      tags_source: 'agent',
      compact_summary_source: 'content_passthrough',
      migration_source: VALID_MIGRATION_SOURCE,
    });
  });

  test('cross-project CREATE composes provenance with generated routing metadata and overwrites spoofing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sams-cp065-cross-project-'));
    const targetProjectDir = join(root, 'target-project');
    const targetStateDir = join(targetProjectDir, '.state');
    mkdirSync(targetStateDir, { recursive: true });
    const targetPath = join(targetStateDir, 'sams.db');
    const bootstrapDb = new Database(targetPath, { create: true });
    bootstrapDb.exec('PRAGMA journal_mode = WAL');
    bootstrapDb.exec('PRAGMA foreign_keys = ON');
    applySchema(bootstrapDb);
    stampAsWriteTarget(bootstrapDb); // release item D: the gate refuses an unstamped target
    seedProjectMeta(bootstrapDb, 'target-project');
    bootstrapDb.close();
    const federationDb = openFederation(root);
    registerProject(federationDb, 'source-project', join(root, 'source-project'), 'Source Project');
    registerProject(federationDb, 'target-project', targetProjectDir, 'Target Project');

    try {
      const input = {
        type: 'observation' as const,
        content: 'Cross-project Markdown migration provenance.',
        target_project: 'target-project',
        migration_source: migrationSource() as unknown as MigrationSource,
        skip_audn: true,
        _crossProjectMetadata: {
          source_project_id: 'spoofed-project',
          source_executor_session_id: 'spoofed-session',
          source_session_index: 999,
          cross_project: false,
          injected: 'spoofed',
        },
      };
      const result = await writeEntry(
        db,
        input as any,
        provider,
        testSessionContext(),
        federationDb,
        'source-project',
      );

      closeCachedTargetDbs();
      const readTargetDb = new Database(targetPath, { readonly: true });
      try {
        const row = readTargetDb.query<{ metadata: string }, [string]>(
          `SELECT metadata FROM state_entries WHERE entry_id = ?`,
        ).get(result.entry_id)!;
        const metadata = JSON.parse(row.metadata);
        expect(metadata.migration_source).toEqual(VALID_MIGRATION_SOURCE);
        expect(metadata.source_project_id).toBe('source-project');
        expect(metadata.source_executor_session_id).toBe('ses_cp065_executor');
        expect(metadata.source_session_index).toBe(testSessionContext().session_index);
        expect(metadata.cross_project).toBe(true);
        expect(metadata.injected).toBeUndefined();
      } finally {
        readTargetDb.close();
      }
    } finally {
      closeCachedTargetDbs();
      try { federationDb.close(); } catch {}
      try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); } catch {}
    }
  });
});

// ─── updateEntry ────────────────────────────────────────────

describe('updateEntry', () => {
  let testEntryId: string;
  let testVersion: number;

  beforeEach(async () => {
    const result = await writeEntry(db, {
      type: 'observation',
      content: 'Original content.',
      title: 'Original Title',
    }, provider);
    testEntryId = result.entry_id;
    testVersion = 1;
  });

  test('updates content field', async () => {
    const result = await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      content: 'Updated content.',
    }, provider);

    expect(result.version).toBe(testVersion + 1);
    expect(result.fields_changed).toContain('content');

    // Verify DB
    const entry = db.query<{ content: string }, [string]>(
      `SELECT content FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId);
    expect(entry?.content).toBe('Updated content.');
  });

  test('updates title field', async () => {
    const result = await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      title: 'New Title',
    }, provider);

    expect(result.fields_changed).toContain('title');
  });

  test('updates multiple fields at once', async () => {
    const result = await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      content: 'Multi-field update.',
      title: 'New Title',
      confidence: 0.95,
    }, provider);

    expect(result.fields_changed).toContain('content');
    expect(result.fields_changed).toContain('title');
    expect(result.fields_changed).toContain('confidence');
    expect(result.version).toBe(testVersion + 1);
  });

  test('throws VersionConflictError on wrong version', async () => {
    try {
      await updateEntry(db, {
        entry_id: testEntryId,
        version: 999, // Wrong version
        content: 'Should fail.',
      }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('VersionConflictError');
      expect(err.expected_version).toBe(999);
      expect(err.actual_version).toBe(testVersion);
    }
  });

  test('throws EntrySupersededError for invalidated entry', async () => {
    // Invalidate the entry
    db.run(
      `UPDATE state_entries SET invalid_at = datetime('now') WHERE entry_id = ?`,
      [testEntryId]
    );

    try {
      await updateEntry(db, {
        entry_id: testEntryId,
        version: testVersion,
        content: 'Should fail.',
      }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('EntrySupersededError');
    }
  });

  test('throws ValidationError for non-existent entry', async () => {
    try {
      await updateEntry(db, {
        entry_id: 'nonexistent:999',
        version: 1,
        content: 'Should fail.',
      }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('ValidationError');
    }
  });

  test('records state_history for each changed field', async () => {
    await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      content: 'Changed content.',
      reason: 'Testing history tracking.',
    }, provider);

    const entry = db.query<{ id: number }, [string]>(
      `SELECT id FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId);

    const history = db.query<{ field_changed: string; change_reason: string | null }, [number]>(
      `SELECT field_changed, change_reason FROM state_history WHERE state_entry_id = ? AND sequence_number > 1`
    ).all(entry!.id);

    expect(history.some(h => h.field_changed === 'content')).toBe(true);
  });

  test('records write_audit_log UPDATE entry', async () => {
    await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      title: 'Audit update test.',
    }, provider);

    const audit = db.query<{ action: string }, []>(
      `SELECT action FROM write_audit_log WHERE action = 'UPDATE' ORDER BY id DESC LIMIT 1`
    ).get();
    expect(audit?.action).toBe('UPDATE');
  });

  test('re-hashes content on content change', async () => {
    const beforeHash = db.query<{ content_hash: string }, [string]>(
      `SELECT content_hash FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId)?.content_hash;

    await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      content: 'Completely different content.',
    }, provider);

    const afterHash = db.query<{ content_hash: string }, [string]>(
      `SELECT content_hash FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId)?.content_hash;

    expect(afterHash).not.toBe(beforeHash);
  });

  test('regenerates compact_summary on content change', async () => {
    await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      content: 'Updated content with new information about the project state.',
    }, provider);

    const entry = db.query<{ compact_summary: string | null }, [string]>(
      `SELECT compact_summary FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId);
    expect(entry?.compact_summary).toBeTruthy();
    expect(entry?.compact_summary).toContain('Updated content');
  });

  test('warns and keeps version when compact_summary is too short', async () => {
    const before = db.query<{ compact_summary: string | null; version: number }, [string]>(
      `SELECT compact_summary, version FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId)!;

    const result = await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      compact_summary: 'short',
    }, provider);

    const after = db.query<{ compact_summary: string | null; version: number }, [string]>(
      `SELECT compact_summary, version FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId)!;

    expect(result.fields_changed).toEqual([]);
    expect(result.version).toBe(before.version);
    expect(result.warnings?.[0]).toContain('compact_summary too short');
    expect(after.version).toBe(before.version);
    expect(after.compact_summary).toBe(before.compact_summary);
  });

  test('warns and keeps version when compact_summary is not shorter than content', async () => {
    const before = db.query<{ compact_summary: string | null; version: number }, [string]>(
      `SELECT compact_summary, version FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId)!;

    const result = await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      compact_summary: 'This summary is longer than the original content.',
    }, provider);

    const after = db.query<{ compact_summary: string | null; version: number }, [string]>(
      `SELECT compact_summary, version FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId)!;

    expect(result.fields_changed).toEqual([]);
    expect(result.version).toBe(before.version);
    expect(result.warnings?.[0]).toContain('must be shorter than the entry content');
    expect(after.version).toBe(before.version);
    expect(after.compact_summary).toBe(before.compact_summary);
  });

  test('invalid compact_summary warning does not abort valid co-change', async () => {
    const result = await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      compact_summary: 'short',
      confidence: 0.42,
    }, provider);

    const after = db.query<{ confidence: number; version: number }, [string]>(
      `SELECT confidence, version FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId)!;

    expect(result.fields_changed).toContain('confidence');
    expect(result.fields_changed).not.toContain('compact_summary');
    expect(result.warnings?.[0]).toContain('compact_summary too short');
    expect(after.confidence).toBe(0.42);
    expect(after.version).toBe(testVersion + 1);
  });

  test('valid compact_summary-only update applies without warnings', async () => {
    const result = await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      compact_summary: 'Valid sum.',
    }, provider);

    const after = db.query<{ compact_summary: string | null; version: number }, [string]>(
      `SELECT compact_summary, version FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId)!;

    expect(result.fields_changed).toEqual(['compact_summary']);
    expect(result.warnings).toBeUndefined();
    expect(after.compact_summary).toBe('Valid sum.');
    expect(after.version).toBe(testVersion + 1);
  });

  test('no-op update returns empty fields_changed', async () => {
    const result = await updateEntry(db, {
      entry_id: testEntryId,
      version: testVersion,
      // No actual changes
    }, provider);

    expect(result.fields_changed).toHaveLength(0);
    expect(result.version).toBe(testVersion); // Version not incremented
  });
});

// ─── supersedeEntry ─────────────────────────────────────────

describe('supersedeEntry', () => {
  let testEntryId: string;

  beforeEach(async () => {
    const result = await writeEntry(db, {
      type: 'observation',
      content: 'Original content to be superseded.',
      title: 'Original Entry',
      subject_type: 'concept',
      subject_id: 'test-concept',
    }, provider);
    testEntryId = result.entry_id;
  });

  test('creates new entry and invalidates old', async () => {
    const result = await supersedeEntry(db, {
      entry_id: testEntryId,
      new_content: 'Updated replacement content.',
      reason: 'New information available.',
    }, provider);

    expect(result.new_entry_id).toBeTruthy();
    expect(result.old_entry_id).toBe(testEntryId);
    expect(result.old_entry_invalidated_at).toBeTruthy();

    // Verify old entry is invalidated
    const oldEntry = db.query<{ invalid_at: string | null; injection_priority: string; epistemic_status: string }, [string]>(
      `SELECT invalid_at, injection_priority, epistemic_status FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId);
    expect(oldEntry?.invalid_at).not.toBeNull();
    expect(oldEntry?.injection_priority).toBe('ARCHIVE');
    expect(oldEntry?.epistemic_status).toBe('superseded');
  });

  test('halves old entry confidence (§7.2, §7.4.1)', async () => {
    // Get original confidence
    const before = db.query<{ confidence: number }, [string]>(
      `SELECT confidence FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId);

    await supersedeEntry(db, {
      entry_id: testEntryId,
      new_content: 'Replacement content.',
      reason: 'Confidence test.',
    }, provider);

    const after = db.query<{ confidence: number; confidence_source: string }, [string]>(
      `SELECT confidence, confidence_source FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId);

    expect(after!.confidence).toBeCloseTo(before!.confidence * 0.5, 4);
    expect(after!.confidence_source).toBe('bayesian');
  });

  test('new entry has supersedes_id pointing to old', async () => {
    const result = await supersedeEntry(db, {
      entry_id: testEntryId,
      new_content: 'New version.',
      reason: 'Link test.',
    }, provider);

    const oldId = db.query<{ id: number }, [string]>(
      `SELECT id FROM state_entries WHERE entry_id = ?`
    ).get(testEntryId)!.id;

    const newEntry = db.query<{ supersedes_id: number | null; supersession_reason: string | null }, [string]>(
      `SELECT supersedes_id, supersession_reason FROM state_entries WHERE entry_id = ?`
    ).get(result.new_entry_id);

    expect(newEntry?.supersedes_id).toBe(oldId);
    expect(newEntry?.supersession_reason).toBe('Link test.');
  });

  test('inherits subject_type/subject_id from old entry', async () => {
    const result = await supersedeEntry(db, {
      entry_id: testEntryId,
      new_content: 'Inherited subject.',
      reason: 'Inheritance test.',
    }, provider);

    const newEntry = db.query<{ subject_type: string | null; subject_id: string | null }, [string]>(
      `SELECT subject_type, subject_id FROM state_entries WHERE entry_id = ?`
    ).get(result.new_entry_id);

    expect(newEntry?.subject_type).toBe('concept');
    expect(newEntry?.subject_id).toBe('test-concept');
  });

  test('override subject on new entry', async () => {
    const result = await supersedeEntry(db, {
      entry_id: testEntryId,
      new_content: 'New subject.',
      reason: 'Override test.',
      subject_type: 'agent',
      subject_id: 'agent-123',
    }, provider);

    const newEntry = db.query<{ subject_type: string | null; subject_id: string | null }, [string]>(
      `SELECT subject_type, subject_id FROM state_entries WHERE entry_id = ?`
    ).get(result.new_entry_id);

    expect(newEntry?.subject_type).toBe('agent');
    expect(newEntry?.subject_id).toBe('agent-123');
  });

  test('records lineage between old and new', async () => {
    const result = await supersedeEntry(db, {
      entry_id: testEntryId,
      new_content: 'Lineage test.',
      reason: 'Lineage test.',
    }, provider);

    const newId = db.query<{ id: number }, [string]>(
      `SELECT id FROM state_entries WHERE entry_id = ?`
    ).get(result.new_entry_id)!.id;

    const lineage = db.query<{ contribution_type: string }, [number]>(
      `SELECT contribution_type FROM state_lineage WHERE synthesized_state_entry_id = ?`
    ).all(newId);
    expect(lineage.length).toBe(1);
    expect(lineage[0].contribution_type).toBe('primary');
  });

  test('records audit log for both old and new', async () => {
    await supersedeEntry(db, {
      entry_id: testEntryId,
      new_content: 'Audit test.',
      reason: 'Audit test.',
    }, provider);

    const audits = db.query<{ action: string }, []>(
      `SELECT action FROM write_audit_log ORDER BY id DESC LIMIT 3`
    ).all();

    const actions = audits.map(a => a.action);
    expect(actions).toContain('SUPERSEDE');
    expect(actions).toContain('CREATE');
  });

  test('throws EntrySupersededError for already-superseded entry', async () => {
    // First supersession
    await supersedeEntry(db, {
      entry_id: testEntryId,
      new_content: 'First replacement.',
      reason: 'First.',
    }, provider);

    // Try to supersede again
    try {
      await supersedeEntry(db, {
        entry_id: testEntryId,
        new_content: 'Second replacement.',
        reason: 'Should fail.',
      }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('EntrySupersededError');
    }
  });
});

// ─── mergeEntries ───────────────────────────────────────────

describe('mergeEntries', () => {
  let sourceIds: string[];

  beforeEach(async () => {
    sourceIds = [];

    // Create source entries — all same type and section, old enough to be merge-eligible
    for (let i = 0; i < 3; i++) {
      const result = await writeEntry(db, {
        type: 'observation',
        content: `Observation ${i + 1}: details about the case analysis phase ${i + 1}.`,
        title: `Observation ${i + 1}`,
        section: 'observations',
        subject_type: 'concept',
        subject_id: 'case-main',
      }, provider);
      expect(result.action).toBe('CREATE');
      expect(result.embedding).toBeUndefined();
      sourceIds.push(result.entry_id);
    }

    // Make entries old enough to pass 48h protection window
    db.run(
      `UPDATE state_entries SET created_at = datetime('now', '-3 days')
       WHERE entry_id IN (${sourceIds.map(() => '?').join(',')})`,
      sourceIds
    );
  });

  test('creates merged entry from 3 sources', async () => {
    const result = await mergeEntries(db, {
      content: 'Merged observation combining all three source observations into one.',
      source_entry_ids: sourceIds,
    }, provider);

    expect(result.new_entry_id).toBeTruthy();
    expect(result.source_entries_invalidated).toEqual(sourceIds);
    expect(result.merge_generation).toBe(1); // max(0) + 1
    expect(result.lineage_ids.length).toBe(3);
  });

  test('merge_generation = max(sources) + 1', async () => {
    // First merge
    const r1 = await mergeEntries(db, {
      content: 'First merge of observations.',
      source_entry_ids: sourceIds.slice(0, 2),
    }, provider);

    expect(r1.merge_generation).toBe(1);

    // Create another source
    const extra = await writeEntry(db, {
      type: 'observation',
      content: 'Extra observation for second merge.',
      section: 'observations',
    }, provider);

    // Make both the merged entry and extra old enough for 48h protection window
    db.run(
      `UPDATE state_entries SET created_at = datetime('now', '-3 days'), modified_at = datetime('now', '-3 days')
       WHERE entry_id IN (?, ?)`,
      [r1.new_entry_id, extra.entry_id]
    );

    // Second merge including the first merged entry
    const r2 = await mergeEntries(db, {
      content: 'Second-generation merge.',
      source_entry_ids: [r1.new_entry_id, extra.entry_id],
    }, provider);

    expect(r2.merge_generation).toBe(2); // max(1,0) + 1
  });

  test('source entries are invalidated and set to superseded', async () => {
    await mergeEntries(db, {
      content: 'Merged content.',
      source_entry_ids: sourceIds,
    }, provider);

    for (const eid of sourceIds) {
      const entry = db.query<{ invalid_at: string | null; injection_priority: string; epistemic_status: string }, [string]>(
        `SELECT invalid_at, injection_priority, epistemic_status FROM state_entries WHERE entry_id = ?`
      ).get(eid);
      expect(entry?.invalid_at).not.toBeNull();
      expect(entry?.injection_priority).toBe('ARCHIVE');
      expect(entry?.epistemic_status).toBe('superseded');
    }
  });

  test('confidence = mean(sources) × 0.9 (§7.4.1)', async () => {
    // Set known confidences
    db.run(`UPDATE state_entries SET confidence = 0.8 WHERE entry_id = ?`, [sourceIds[0]]);
    db.run(`UPDATE state_entries SET confidence = 0.9 WHERE entry_id = ?`, [sourceIds[1]]);
    db.run(`UPDATE state_entries SET confidence = 0.7 WHERE entry_id = ?`, [sourceIds[2]]);
    // Mean = (0.8 + 0.9 + 0.7) / 3 = 0.8. × 0.9 = 0.72

    const result = await mergeEntries(db, {
      content: 'Confidence merge test.',
      source_entry_ids: sourceIds,
    }, provider);

    const newEntry = db.query<{ confidence: number; confidence_source: string }, [string]>(
      `SELECT confidence, confidence_source FROM state_entries WHERE entry_id = ?`
    ).get(result.new_entry_id);

    expect(newEntry!.confidence).toBeCloseTo(0.72, 2);
    expect(newEntry!.confidence_source).toBe('derived');
  });

  test('deliberate merge accepts recent entries without an age lock', async () => {
    // Create a very recent entry
    const recent = await writeEntry(db, {
      type: 'observation',
      content: 'Very recent observation.',
      section: 'observations',
    }, provider);
    // Don't age it — it's within 48h window

    const merged = await mergeEntries(db, { content: 'Merged recent entry.', source_entry_ids: [sourceIds[0], recent.entry_id] }, provider);
    expect(merged.source_entries_invalidated).toEqual([sourceIds[0], recent.entry_id]);
  });

  test('ALWAYS_LOADED entries cannot be merged', async () => {
    // Make one entry ALWAYS_LOADED
    db.run(`UPDATE state_entries SET injection_priority = 'ALWAYS_LOADED' WHERE entry_id = ?`, [sourceIds[0]]);

    try {
      await mergeEntries(db, {
        content: 'Should fail — ALWAYS_LOADED entry.',
        source_entry_ids: sourceIds,
      }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('ProtectedEntryError');
      expect(err.protected_entries[0].reason).toBe('always_loaded');
    }
  });

  test('preserve_until blocks merge', async () => {
    // Set preserve_until in the future
    db.run(
      `UPDATE state_entries SET preserve_until = datetime('now', '+7 days') WHERE entry_id = ?`,
      [sourceIds[0]]
    );

    try {
      await mergeEntries(db, {
        content: 'Should fail — preserved entry.',
        source_entry_ids: sourceIds,
      }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('ProtectedEntryError');
      expect(err.protected_entries[0].preserve_until).toBeTruthy();
    }
  });

  test('creates state_lineage records', async () => {
    const result = await mergeEntries(db, {
      content: 'Lineage test merge.',
      source_entry_ids: sourceIds,
    }, provider);

    const newId = db.query<{ id: number }, [string]>(
      `SELECT id FROM state_entries WHERE entry_id = ?`
    ).get(result.new_entry_id)!.id;

    const lineage = db.query<{ contribution_type: string }, [number]>(
      `SELECT contribution_type FROM state_lineage WHERE synthesized_state_entry_id = ?`
    ).all(newId);

    expect(lineage.length).toBe(3);
    expect(lineage.every(l => l.contribution_type === 'primary')).toBe(true);
  });

  test('infers type from common source type', async () => {
    const result = await mergeEntries(db, {
      content: 'Inferred type merge.',
      source_entry_ids: sourceIds,
    }, provider);

    const newEntry = db.query<{ type: string }, [string]>(
      `SELECT type FROM state_entries WHERE entry_id = ?`
    ).get(result.new_entry_id);

    expect(newEntry?.type).toBe('observation');
  });

  test('throws when mixed types and no explicit type', async () => {
    // Change one source to a different type
    db.run(`UPDATE state_entries SET type = 'decision' WHERE entry_id = ?`, [sourceIds[0]]);

    try {
      await mergeEntries(db, {
        content: 'Mixed type merge.',
        source_entry_ids: sourceIds,
      }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('ValidationError');
      expect(err.message).toContain('mixed types');
    }
  });

  test('explicit type overrides when sources have mixed types', async () => {
    db.run(`UPDATE state_entries SET type = 'decision' WHERE entry_id = ?`, [sourceIds[0]]);

    const result = await mergeEntries(db, {
      content: 'Explicit type override.',
      source_entry_ids: sourceIds,
      type: 'observation',
    }, provider);

    const newEntry = db.query<{ type: string }, [string]>(
      `SELECT type FROM state_entries WHERE entry_id = ?`
    ).get(result.new_entry_id);

    expect(newEntry?.type).toBe('observation');
  });

  test('inherits common subject_type/subject_id', async () => {
    const result = await mergeEntries(db, {
      content: 'Subject inheritance test.',
      source_entry_ids: sourceIds,
    }, provider);

    const newEntry = db.query<{ subject_type: string | null; subject_id: string | null }, [string]>(
      `SELECT subject_type, subject_id FROM state_entries WHERE entry_id = ?`
    ).get(result.new_entry_id);

    expect(newEntry?.subject_type).toBe('concept');
    expect(newEntry?.subject_id).toBe('case-main');
  });

  test('records audit log entries for sources and new entry', async () => {
    const before = db.query<{ cnt: number }, []>(
      `SELECT COUNT(*) as cnt FROM write_audit_log`
    ).get()!.cnt;

    await mergeEntries(db, {
      content: 'Audit test merge.',
      source_entry_ids: sourceIds,
    }, provider);

    const after = db.query<{ cnt: number }, []>(
      `SELECT COUNT(*) as cnt FROM write_audit_log`
    ).get()!.cnt;

    // Should have 3 DELETE + 1 CREATE = 4 new audit records
    expect(after - before).toBe(4);
  });

  test('validates minimum 2 source entries', async () => {
    try {
      await mergeEntries(db, {
        content: 'Should fail.',
        source_entry_ids: [sourceIds[0]],
      }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('ValidationError');
      expect(err.message).toContain('at least 2');
    }
  });

  test('validates content is required', async () => {
    try {
      await mergeEntries(db, {
        content: '',
        source_entry_ids: sourceIds,
      }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('ValidationError');
    }
  });

  test('merge generation ≥ 3 emits warning', async () => {
    // Create chain of merges
    const r1 = await mergeEntries(db, {
      content: 'Gen 1 merge.',
      source_entry_ids: sourceIds.slice(0, 2),
    }, provider);
    // r1 is gen 1

    const extra1 = await writeEntry(db, {
      type: 'observation', content: 'Extra 1.', section: 'observations',
    }, provider);
    // Age both r1 and extra1
    db.run(
      `UPDATE state_entries SET created_at = datetime('now', '-3 days'), modified_at = datetime('now', '-3 days')
       WHERE entry_id IN (?, ?)`,
      [r1.new_entry_id, extra1.entry_id]
    );

    const r2 = await mergeEntries(db, {
      content: 'Gen 2 merge.',
      source_entry_ids: [r1.new_entry_id, extra1.entry_id],
    }, provider);
    // r2 is gen 2

    const extra2 = await writeEntry(db, {
      type: 'observation', content: 'Extra 2.', section: 'observations',
    }, provider);
    // Age both r2 and extra2
    db.run(
      `UPDATE state_entries SET created_at = datetime('now', '-3 days'), modified_at = datetime('now', '-3 days')
       WHERE entry_id IN (?, ?)`,
      [r2.new_entry_id, extra2.entry_id]
    );

    const r3 = await mergeEntries(db, {
      content: 'Gen 3 merge — should warn.',
      source_entry_ids: [r2.new_entry_id, extra2.entry_id],
    }, provider);

    expect(r3.merge_generation).toBe(3);
    expect(r3.warning).toBeTruthy();
    // Warning could be HIGH_MERGE_GENERATION or LOW_SOURCE_COHERENCE
    // (coherence check happens first, so if sources are semantically distant
    // that warning may take precedence)
    expect(['HIGH_MERGE_GENERATION', 'LOW_SOURCE_COHERENCE']).toContain(r3.warning!.type);
  });
});

// ─── CP-056: write-evolution re-derivation correctness ───────

describe('CP-056: type/section re-derivation and reclassification guardrails', () => {
  type Row = {
    id: number;
    entry_id: string;
    type: EntryType;
    section: string | null;
    title: string | null;
    content: string;
    injection_priority: string;
    foundational: number;
    preserve_until: string | null;
    valid_at: string | null;
    tags: string | null;
    triggers: string | null;
    supersedes_id: number | null;
    invalid_at: string | null;
  };

  function getRow(entryId: string): Row {
    return db.query<Row, [string]>(
      `SELECT id, entry_id, type, section, title, content, injection_priority,
              foundational, preserve_until, valid_at, tags, triggers,
              supersedes_id, invalid_at
       FROM state_entries WHERE entry_id = ?`,
    ).get(entryId)!;
  }

  function formatSingle(row: Row): string {
    const state: InjectionState = {
      tier_1_content: [{
        entry_id: row.entry_id,
        type: row.type,
        section: row.section,
        title: row.title,
        content: row.content,
        confidence: 0.8,
        relevance_score: 1,
      }],
      tier_2_content: [],
      delta_summary: null,
      notifications: [],
      available_state_index: [],
      top_tags: '',
      metadata: {
        project_id: 'test-project',
        project_name: 'Test Project',
        tokens_used: 0,
        tokens_remaining: 0,
        tier_1_entries: 1,
        tier_2_entries: 0,
        entries_available: 1,
        session_boundary: null,
        cold_start: false,
        scoring_mode: 'base',
      },
    };
    return formatInjection(state);
  }

  async function makeEntry(type: EntryType, content: string, section?: string) {
    return await writeEntry(db, { type, content, section, title: `${type} title ${content}` }, provider);
  }

  function insertInactivePhysicalEntry(entryId: string, content: string): void {
    db.query(
      `INSERT INTO state_entries (
         entry_id, type, section, title, content, actor_type, actor_id, injection_priority,
         created_at, modified_at
       ) VALUES (?, 'context_consolidated', 'consolidated', ?, ?, 'system', 'icm', 'ARCHIVE',
                 datetime('now', '-3 days'), datetime('now', '-3 days'))`,
    ).run(entryId, entryId, content);
  }

  async function expectValidationField(promise: Promise<unknown>, field: string): Promise<void> {
    try {
      await promise;
      throw new Error(`expected ValidationError for ${field}`);
    } catch (error: any) {
      expect(error.name).toBe('ValidationError');
      expect(error.field).toBe(field);
    }
  }

  test('supersede type change creates correctly typed successor and Working Model formatting', async () => {
    const old = await makeEntry('observation', 'Wrongly typed working model content.', 'observations');

    const result = await supersedeEntry(db, {
      entry_id: old.entry_id,
      new_content: 'Corrected working model content.',
      reason: 'Reconceptualize as working model.',
      type: 'working_model',
      section: 'summary',
    }, provider);

    const successor = getRow(result.new_entry_id);
    const predecessor = getRow(old.entry_id);
    expect(successor.type).toBe('working_model');
    expect(successor.injection_priority).toBe('ALWAYS_LOADED');
    expect(successor.foundational).toBe(0);
    expect(successor.supersedes_id).toBe(predecessor.id);
    expect(predecessor.invalid_at).not.toBeNull();
    expect(result.successor_metadata?.type.source).toBe('explicit');
    expect(result.successor_metadata?.injection_priority.source).toBe('re-derived');

    const rendered = formatSingle(successor);
    // CP-stm-085 A1: group headings are `##`, and each full entry has its own addressed `###` heading
    // naming its type, so the successor renders inside the Working Model group as a working_model.
    expect(rendered).toContain('\n## Working Model\n### ');
    expect(rendered).toMatch(/^### \S+ · .* · working_model · /m);
    expect(rendered).not.toContain('Recent Observations');
  });

  test('derived-default update reclassifications re-derive tier in both directions', async () => {
    const constraint = await makeEntry('constraint', 'Constraint default that should drop.');
    const observation = await makeEntry('observation', 'Observation default that should rise.');

    await updateEntry(db, {
      entry_id: constraint.entry_id,
      version: 1,
      type: 'observation',
      reason: 'Correct type label.',
    }, provider);
    await updateEntry(db, {
      entry_id: observation.entry_id,
      version: 1,
      type: 'constraint',
      reason: 'Correct type label.',
    }, provider);

    expect(getRow(constraint.entry_id).injection_priority).toBe('SEARCH_AVAILABLE');
    expect(getRow(constraint.entry_id).foundational).toBe(0);
    expect(getRow(observation.entry_id).injection_priority).toBe('ALWAYS_LOADED');
    expect(getRow(observation.entry_id).foundational).toBe(1);
  });

  test('derived-default supersede reclassifications re-derive tier in both directions', async () => {
    const constraint = await makeEntry('constraint', 'Constraint successor should drop.');
    const observation = await makeEntry('observation', 'Observation successor should rise.');

    const drop = await supersedeEntry(db, {
      entry_id: constraint.entry_id,
      new_content: 'Reclassified observation successor.',
      reason: 'Correct successor type.',
      type: 'observation',
    }, provider);
    const rise = await supersedeEntry(db, {
      entry_id: observation.entry_id,
      new_content: 'Reclassified constraint successor.',
      reason: 'Correct successor type.',
      type: 'constraint',
    }, provider);

    expect(getRow(drop.new_entry_id).injection_priority).toBe('SEARCH_AVAILABLE');
    expect(getRow(drop.new_entry_id).foundational).toBe(0);
    expect(getRow(rise.new_entry_id).injection_priority).toBe('ALWAYS_LOADED');
    expect(getRow(rise.new_entry_id).foundational).toBe(1);
  });

  test('deliberate tier pins survive update and supersede reclassification', async () => {
    const demoted = await makeEntry('constraint', 'Constraint deliberately demoted.');
    db.run(`UPDATE state_entries SET injection_priority = 'SEARCH_AVAILABLE' WHERE entry_id = ?`, [demoted.entry_id]);

    await updateEntry(db, {
      entry_id: demoted.entry_id,
      version: 1,
      type: 'observation',
      reason: 'Correct type while preserving demotion.',
    }, provider);

    const promoted = await makeEntry('working_model', 'Working model deliberately promoted.', 'working-model');
    db.run(`UPDATE state_entries SET injection_priority = 'ALWAYS_LOADED' WHERE entry_id = ?`, [promoted.entry_id]);
    const result = await supersedeEntry(db, {
      entry_id: promoted.entry_id,
      new_content: 'Successor preserves promotion.',
      reason: 'Reclassify while preserving promotion.',
      type: 'observation',
    }, provider);

    expect(getRow(demoted.entry_id).injection_priority).toBe('SEARCH_AVAILABLE');
    expect(getRow(result.new_entry_id).injection_priority).toBe('ALWAYS_LOADED');
    expect(result.successor_metadata?.injection_priority.source).toBe('preserved');
  });

  test('explicit injection_priority wins for update and supersede', async () => {
    const updateTarget = await makeEntry('observation', 'Explicit update tier.');
    const supersedeTarget = await makeEntry('observation', 'Explicit supersede tier.');

    await updateEntry(db, {
      entry_id: updateTarget.entry_id,
      version: 1,
      type: 'constraint',
      injection_priority: 'SEARCH_AVAILABLE',
      reason: 'Explicitly keep searchable.',
    }, provider);
    const supersede = await supersedeEntry(db, {
      entry_id: supersedeTarget.entry_id,
      new_content: 'Explicit tier successor.',
      reason: 'Explicitly keep searchable.',
      type: 'constraint',
      injection_priority: 'SEARCH_AVAILABLE',
    }, provider);

    expect(getRow(updateTarget.entry_id).injection_priority).toBe('SEARCH_AVAILABLE');
    expect(getRow(supersede.new_entry_id).injection_priority).toBe('SEARCH_AVAILABLE');
    expect(supersede.successor_metadata?.injection_priority.source).toBe('explicit');
  });

  test('section update re-derives default tier but preserves a deliberate tier pin', async () => {
    const defaultTier = await makeEntry('working_model', 'Summary default tier.', 'summary');
    await updateEntry(db, {
      entry_id: defaultTier.entry_id,
      version: 1,
      section: 'working-model',
    }, provider);

    const pinned = await makeEntry('working_model', 'Pinned non-summary working model.', 'working-model');
    db.run(`UPDATE state_entries SET injection_priority = 'ALWAYS_LOADED' WHERE entry_id = ?`, [pinned.entry_id]);
    await updateEntry(db, {
      entry_id: pinned.entry_id,
      version: 1,
      section: 'analysis',
    }, provider);

    expect(getRow(defaultTier.entry_id).injection_priority).toBe('SEARCH_AVAILABLE');
    expect(getRow(pinned.entry_id).injection_priority).toBe('ALWAYS_LOADED');
  });

  test('foundational differs-from-old re-derives defaults, preserves pins, and honors explicit update', async () => {
    const updateDefault = await makeEntry('constraint', 'Default foundational should drop.');
    await updateEntry(db, {
      entry_id: updateDefault.entry_id,
      version: 1,
      type: 'observation',
      reason: 'Correct type label.',
    }, provider);

    const supersedeDefault = await makeEntry('observation', 'Default foundational should rise.');
    const supersedeResult = await supersedeEntry(db, {
      entry_id: supersedeDefault.entry_id,
      new_content: 'Constraint successor should be foundational.',
      reason: 'Correct successor type.',
      type: 'constraint',
    }, provider);

    const pinned = await makeEntry('constraint', 'Pinned foundational demotion.');
    db.run(`UPDATE state_entries SET foundational = 0 WHERE entry_id = ?`, [pinned.entry_id]);
    const pinnedResult = await supersedeEntry(db, {
      entry_id: pinned.entry_id,
      new_content: 'Pinned foundational demotion successor.',
      reason: 'Preserve foundational pin.',
      type: 'observation',
    }, provider);

    const explicit = await makeEntry('observation', 'Explicit foundational promotion.');
    await updateEntry(db, {
      entry_id: explicit.entry_id,
      version: 1,
      type: 'observation',
      foundational: true,
      reason: 'Explicit foundational pin.',
    }, provider);

    expect(getRow(updateDefault.entry_id).foundational).toBe(0);
    expect(getRow(supersedeResult.new_entry_id).foundational).toBe(1);
    expect(getRow(pinnedResult.new_entry_id).foundational).toBe(0);
    expect(pinnedResult.successor_metadata?.foundational.source).toBe('preserved');
    expect(getRow(explicit.entry_id).foundational).toBe(1);
  });

  test('supersede inherits preserve_until by default, honors explicit override, and leaves valid_at NULL', async () => {
    const inherited = await makeEntry('observation', 'Preserve window inherited.');
    db.run(
      `UPDATE state_entries SET preserve_until = '2099-01-01T00:00:00', valid_at = '2020-01-01T00:00:00' WHERE entry_id = ?`,
      [inherited.entry_id],
    );
    const inheritedResult = await supersedeEntry(db, {
      entry_id: inherited.entry_id,
      new_content: 'Successor inherits preserve window.',
      reason: 'Preserve inheritance test.',
    }, provider);

    const overridden = await makeEntry('observation', 'Preserve window overridden.');
    db.run(`UPDATE state_entries SET preserve_until = '2099-01-01T00:00:00' WHERE entry_id = ?`, [overridden.entry_id]);
    const overrideResult = await supersedeEntry(db, {
      entry_id: overridden.entry_id,
      new_content: 'Successor overrides preserve window.',
      reason: 'Preserve override test.',
      preserve_until: '2100-01-01T00:00:00',
    }, provider);

    const inheritedRow = getRow(inheritedResult.new_entry_id);
    const overrideRow = getRow(overrideResult.new_entry_id);
    expect(inheritedRow.preserve_until).toBe('2099-01-01T00:00:00');
    expect(inheritedRow.valid_at).toBeNull();
    expect(inheritedResult.successor_metadata?.preserve_until.source).toBe('inherited');
    expect(overrideRow.preserve_until).toBe('2100-01-01T00:00:00');
    expect(overrideResult.successor_metadata?.preserve_until.source).toBe('explicit');
  });

  test('type-changing update requires reason and records type history when reason is supplied', async () => {
    const entry = await makeEntry('decision', 'Type history update.');

    await expect(updateEntry(db, {
      entry_id: entry.entry_id,
      version: 1,
      type: 'constraint',
    }, provider)).rejects.toThrow(/reason is required/);

    const titleOnly = await updateEntry(db, {
      entry_id: entry.entry_id,
      version: 1,
      title: 'No reason still allowed for non-type update.',
    }, provider);
    expect(titleOnly.fields_changed).toContain('title');

    const changed = await updateEntry(db, {
      entry_id: entry.entry_id,
      version: 2,
      type: 'constraint',
      reason: 'Correct type for audit.',
    }, provider);
    expect(changed.version).toBe(3);
    expect(changed.fields_changed).toContain('type');
    expect(changed.fields_changed).toContain('injection_priority');
    expect(changed.fields_changed).toContain('foundational');

    const row = getRow(entry.entry_id);
    const history = db.query<{ field_changed: string; old_value: string | null; new_value: string }, [number]>(
      `SELECT field_changed, old_value, new_value FROM state_history
       WHERE state_entry_id = ? AND field_changed = 'type' ORDER BY sequence_number DESC LIMIT 1`,
    ).get(row.id)!;
    expect(history.old_value).toBe('decision');
    expect(history.new_value).toBe('constraint');
  });

  test('legacy supersede preserves prior behavior except preserve_until inheritance', async () => {
    const entry = await makeEntry('observation', 'Legacy supersede defaults.');
    db.run(
      `UPDATE state_entries
       SET tags = ?, triggers = ?, preserve_until = '2099-01-01T00:00:00', valid_at = '2020-01-01T00:00:00'
       WHERE entry_id = ?`,
      [JSON.stringify(['tag-a']), JSON.stringify(['trigger-a']), entry.entry_id],
    );

    const result = await supersedeEntry(db, {
      entry_id: entry.entry_id,
      new_content: 'Legacy successor.',
      reason: 'Legacy compatibility.',
    }, provider);

    const successor = getRow(result.new_entry_id);
    expect(successor.type).toBe('observation');
    expect(successor.valid_at).toBeNull();
    expect(successor.tags).toBe(JSON.stringify(['tag-a']));
    expect(successor.triggers).toBe(JSON.stringify(['trigger-a']));
    expect(successor.preserve_until).toBe('2099-01-01T00:00:00');
  });

  test('create rejects inactive output and retains an active positive control', async () => {
    const countBefore = db.query<{ cnt: number }, []>(
      `SELECT COUNT(*) AS cnt FROM state_entries`,
    ).get()!.cnt;
    await expectValidationField(writeEntry(db, {
      type: 'context_consolidated' as any,
      content: 'Agent cannot create a retired application type.',
    }, provider), 'type');
    expect(db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_entries`).get()!.cnt).toBe(countBefore);

    const active = await writeEntry(db, {
      type: 'observation',
      content: 'Active create control.',
    }, provider);
    expect(active.action).toBe('CREATE');
    expect(getRow(active.entry_id).type).toBe('observation');
  });

  test('update rejects inactive target and output while active update remains supported', async () => {
    insertInactivePhysicalEntry('ctx:update', 'Inactive update target.');
    await expectValidationField(updateEntry(db, {
      entry_id: 'ctx:update',
      version: 1,
      type: 'observation',
      title: 'No inactive-to-active repair.',
      reason: 'Ordinary update cannot repair retired state.',
    }, provider), 'entry_id');
    expect(db.query<{ type: string; title: string }, [string]>(
      `SELECT type, title FROM state_entries WHERE entry_id = ?`,
    ).get('ctx:update')).toEqual({ type: 'context_consolidated', title: 'ctx:update' });

    const active = await makeEntry('observation', 'Active update target.');
    await expectValidationField(updateEntry(db, {
      entry_id: active.entry_id,
      version: 1,
      type: 'context_consolidated' as any,
      reason: 'Retired output must fail.',
    }, provider), 'type');
    expect(getRow(active.entry_id).type).toBe('observation');
    expect(getRow(active.entry_id).content).toBe('Active update target.');

    const updated = await updateEntry(db, {
      entry_id: active.entry_id,
      version: 1,
      title: 'Active update control.',
    }, provider);
    expect(updated.fields_changed).toContain('title');
    expect(getRow(active.entry_id).title).toBe('Active update control.');
  });

  test('supersede rejects inactive source and output while active supersession remains supported', async () => {
    insertInactivePhysicalEntry('ctx:supersede', 'Inactive supersession source.');
    await expectValidationField(supersedeEntry(db, {
      entry_id: 'ctx:supersede',
      new_content: 'No active successor from a retired source.',
      reason: 'Ordinary supersede cannot repair retired state.',
      type: 'observation',
    }, provider), 'entry_id');
    expect(db.query<{ invalid_at: string | null }, [string]>(
      `SELECT invalid_at FROM state_entries WHERE entry_id = ?`,
    ).get('ctx:supersede')!.invalid_at).toBeNull();

    const active = await makeEntry('observation', 'Active supersession target.');
    await expectValidationField(supersedeEntry(db, {
      entry_id: active.entry_id,
      new_content: 'Retired successor output.',
      reason: 'Retired output must fail.',
      type: 'context_consolidated' as any,
    }, provider), 'type');
    expect(getRow(active.entry_id).invalid_at).toBeNull();

    const successor = await supersedeEntry(db, {
      entry_id: active.entry_id,
      new_content: 'Active supersession control.',
      reason: 'Active-to-active remains supported.',
    }, provider);
    expect(getRow(successor.new_entry_id).type).toBe('observation');
    expect(getRow(active.entry_id).invalid_at).not.toBeNull();
  });

  test('merge rejects inactive sources and output while active merge remains supported', async () => {
    const mergeA = await makeEntry('observation', 'Active merge A.');
    const mergeB = await makeEntry('observation', 'Active merge B.');
    db.run(
      `UPDATE state_entries SET created_at = datetime('now', '-3 days'), modified_at = datetime('now', '-3 days')
       WHERE entry_id IN (?, ?)`,
      [mergeA.entry_id, mergeB.entry_id],
    );
    insertInactivePhysicalEntry('ctx:merge', 'Inactive merge source.');
    provider.embedDocumentCalls = [];

    await expectValidationField(mergeEntries(db, {
      content: 'No merge may consume retired semantic state.',
      source_entry_ids: ['ctx:merge', mergeA.entry_id],
      type: 'observation',
    }, provider), 'source_entry_ids');
    expect(provider.embedDocumentCalls).toHaveLength(0);
    expect(getRow(mergeA.entry_id).invalid_at).toBeNull();

    await expectValidationField(mergeEntries(db, {
      content: 'Retired merge output must fail.',
      source_entry_ids: [mergeA.entry_id, mergeB.entry_id],
      type: 'context_consolidated' as any,
    }, provider), 'type');
    expect(getRow(mergeA.entry_id).invalid_at).toBeNull();
    expect(getRow(mergeB.entry_id).invalid_at).toBeNull();

    const merged = await mergeEntries(db, {
      content: 'Active merge control.',
      source_entry_ids: [mergeA.entry_id, mergeB.entry_id],
    }, provider);
    expect(getRow(merged.new_entry_id).type).toBe('observation');
    expect(merged.source_entries_invalidated).toEqual([mergeA.entry_id, mergeB.entry_id]);
  });
});

// ─── CP-052 C-04: updateEntry recreates the FTS trigger column-scoped ──────────

describe('CP-052: updateEntry keeps the FTS trigger column-scoped (C-04 must-fix)', () => {
  test('after a content update, state_entries_fts_update is recreated column-scoped (not unqualified)', async () => {
    const w = await writeEntry(db, {
      type: 'observation',
      content: 'Original content for trigger check.',
      title: 'T',
    }, provider);

    const upd = await updateEntry(db, {
      entry_id: w.entry_id,
      version: 1,
      content: 'Revised content for trigger check.',
    }, provider);
    expect(upd.fields_changed).toContain('content');

    const sql = db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='state_entries_fts_update'",
    ).get()?.sql ?? '';
    // The recreate must be the column-scoped form, NOT the unqualified `AFTER UPDATE ON`.
    expect(sql).toContain('AFTER UPDATE OF title, content, section, tags, triggers');
    expect(sql).not.toContain('AFTER UPDATE ON state_entries');

    // A subsequent provenance-only (non-FTS) raw UPDATE must not fire the trigger → no crash.
    expect(() => {
      db.exec(`UPDATE state_entries SET director_session_id='ses_dir' WHERE entry_id='${w.entry_id}'`);
    }).not.toThrow();
  });
});
