/**
 * Tests — Write Path Tools (§4.1)
 * writeEntry, updateEntry, supersedeEntry, mergeEntries
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';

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

describe('writeEntry', () => {
  test('wraps processWritePipeline — creates entry', async () => {
    const result = await writeEntry(db, {
      type: 'observation',
      content: 'A new observation.',
    }, provider);

    expect(result.action).toBe('CREATE');
    expect(result.entry_id).toBeTruthy();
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

  test('48h protection window blocks recent entries', async () => {
    // Create a very recent entry
    const recent = await writeEntry(db, {
      type: 'observation',
      content: 'Very recent observation.',
      section: 'observations',
    }, provider);
    // Don't age it — it's within 48h window

    try {
      await mergeEntries(db, {
        content: 'Should fail — recent entry.',
        source_entry_ids: [sourceIds[0], recent.entry_id],
      }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('ProtectedEntryError');
      expect(err.protected_entries.some((e: any) => e.entry_id === recent.entry_id)).toBe(true);
    }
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
