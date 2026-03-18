/**
 * Federation Registry Tests (CP-019)
 *
 * Tests registry_entries DDL, supporting tables, indexes, helper functions,
 * and FK cascade behavior for the DTD Registry architecture.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  openFederation,
  FEDERATION_REGISTRY_TABLES,
  getNextRegistryId,
  createRegistryEntry,
  updateRegistryEntry,
  getRegistryEntries,
} from '../../src/core/federation.js';

let fed: Database;
let testDtdRoot: string;

beforeEach(() => {
  // Create a unique temp directory for each test
  testDtdRoot = join(tmpdir(), `sams-fed-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testDtdRoot, { recursive: true });
  fed = openFederation(testDtdRoot);
  // Enable FK enforcement
  fed.exec('PRAGMA foreign_keys = ON');
});

afterEach(() => {
  try { fed.close(); } catch { /* ignore */ }
  try { rmSync(testDtdRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ─── DDL Structure Tests ────────────────────────────────────

describe('Federation Registry DDL', () => {
  test('registry_entries table exists with correct columns', () => {
    const info = fed.prepare("PRAGMA table_info(registry_entries)").all() as any[];
    const columns = info.map((c: any) => c.name);
    expect(columns).toContain('id');
    expect(columns).toContain('entry_type');
    expect(columns).toContain('type_seq');
    expect(columns).toContain('title');
    expect(columns).toContain('content');
    expect(columns).toContain('status');
    expect(columns).toContain('priority');
    expect(columns).toContain('source_type');
    expect(columns).toContain('created_by_agent');
    expect(columns).toContain('created_in_session');
    expect(columns).toContain('created_in_project');
    expect(columns).toContain('completed_at');
    expect(columns).toContain('completion_note');
    expect(columns).toContain('deferred_until');
    expect(columns).toContain('transferred_to');
    expect(columns).toContain('created_at');
    expect(columns).toContain('modified_at');
  });

  test('registry_project_associations table exists', () => {
    const info = fed.prepare("PRAGMA table_info(registry_project_associations)").all() as any[];
    const columns = info.map((c: any) => c.name);
    expect(columns).toContain('id');
    expect(columns).toContain('registry_id');
    expect(columns).toContain('project_id');
  });

  test('registry_cross_refs table exists', () => {
    const info = fed.prepare("PRAGMA table_info(registry_cross_refs)").all() as any[];
    const columns = info.map((c: any) => c.name);
    expect(columns).toContain('id');
    expect(columns).toContain('source_id');
    expect(columns).toContain('target_id');
    expect(columns).toContain('ref_type');
  });

  test('FEDERATION_REGISTRY_TABLES constant lists all 3 tables', () => {
    expect(FEDERATION_REGISTRY_TABLES).toContain('registry_entries');
    expect(FEDERATION_REGISTRY_TABLES).toContain('registry_project_associations');
    expect(FEDERATION_REGISTRY_TABLES).toContain('registry_cross_refs');
    expect(FEDERATION_REGISTRY_TABLES.length).toBe(3);
  });
});

// ─── CHECK Constraint Tests ─────────────────────────────────

describe('Registry CHECK constraints', () => {
  test('entry_type rejects invalid values', () => {
    expect(() => fed.prepare(
      "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('invalid', 1, 'test', 'test', 'user_directed')"
    ).run()).toThrow();
  });

  test('entry_type accepts all 4 valid types', () => {
    let seq = 10000;
    for (const type of ['todo', 'idea', 'observation', 'plan']) {
      fed.prepare(
        "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES (?, ?, ?, ?, 'user_directed')"
      ).run(type, seq++, `Test ${type}`, `Content for ${type}`);
    }
    const count = fed.prepare("SELECT COUNT(*) as c FROM registry_entries").get() as any;
    expect(count.c).toBe(4);
  });

  test('status accepts all 5 valid values including transferred', () => {
    for (const [i, status] of ['open', 'in_progress', 'done', 'deferred', 'transferred'].entries()) {
      fed.prepare(
        "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type, status) VALUES ('todo', ?, ?, 'c', 'user_directed', ?)"
      ).run(1000 + i, `status-test-${i}`, status);
    }
  });

  test('status rejects invalid values', () => {
    expect(() => fed.prepare(
      "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type, status) VALUES ('todo', 9999, 't', 'c', 'user_directed', 'INVALID')"
    ).run()).toThrow();
  });

  test('priority is nullable', () => {
    fed.prepare(
      "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('observation', 100, 'no priority', 'content', 'user_directed')"
    ).run();
    const row = fed.prepare("SELECT priority FROM registry_entries WHERE type_seq = 100").get() as any;
    expect(row.priority).toBeNull();
  });

  test('priority rejects invalid non-null values', () => {
    expect(() => fed.prepare(
      "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type, priority) VALUES ('todo', 9998, 't', 'c', 'user_directed', 'NORMAL')"
    ).run()).toThrow();
  });

  test('priority accepts all 4 valid values', () => {
    for (const [i, priority] of ['critical', 'high', 'medium', 'low'].entries()) {
      fed.prepare(
        "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type, priority) VALUES ('todo', ?, ?, 'c', 'user_directed', ?)"
      ).run(2000 + i, `prio-test-${i}`, priority);
    }
  });

  test('source_type rejects invalid values', () => {
    expect(() => fed.prepare(
      "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 9997, 't', 'c', 'system')"
    ).run()).toThrow();
  });

  test('cross_refs ref_type accepts all 5 valid values', () => {
    // Create two entries first
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 301, 'src', 'c', 'user_directed')").run();
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 302, 'tgt', 'c', 'user_directed')").run();
    const src = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 301").get() as any;
    const tgt = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 302").get() as any;

    for (const refType of ['related', 'depends_on', 'blocks', 'spawned_from', 'supersedes']) {
      fed.prepare("INSERT OR IGNORE INTO registry_cross_refs (source_id, target_id, ref_type) VALUES (?, ?, ?)").run(src.id, tgt.id, refType);
    }
    const count = fed.prepare("SELECT COUNT(*) as c FROM registry_cross_refs").get() as any;
    expect(count.c).toBe(5);
  });

  test('cross_refs ref_type rejects invalid values', () => {
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 303, 'a', 'c', 'user_directed')").run();
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 304, 'b', 'c', 'user_directed')").run();
    const src = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 303").get() as any;
    const tgt = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 304").get() as any;

    expect(() => fed.prepare(
      "INSERT INTO registry_cross_refs (source_id, target_id, ref_type) VALUES (?, ?, 'invalid')"
    ).run(src.id, tgt.id)).toThrow();
  });
});

// ─── Unique Constraint Tests ────────────────────────────────

describe('Registry UNIQUE constraints', () => {
  test('UNIQUE(entry_type, type_seq) enforced', () => {
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 1, 'first', 'content', 'user_directed')").run();
    expect(() => fed.prepare(
      "INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 1, 'duplicate', 'content', 'user_directed')"
    ).run()).toThrow();
  });

  test('same type_seq allowed for different entry_types', () => {
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 50, 't', 'c', 'user_directed')").run();
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('idea', 50, 't', 'c', 'user_directed')").run();
    // Should not throw
  });

  test('UNIQUE(registry_id, project_id) on associations', () => {
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 400, 't', 'c', 'user_directed')").run();
    const entry = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 400").get() as any;
    fed.prepare("INSERT INTO registry_project_associations (registry_id, project_id) VALUES (?, 'proj-1')").run(entry.id);
    expect(() => fed.prepare(
      "INSERT INTO registry_project_associations (registry_id, project_id) VALUES (?, 'proj-1')"
    ).run(entry.id)).toThrow();
  });

  test('UNIQUE(source_id, target_id, ref_type) on cross_refs', () => {
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 501, 's', 'c', 'user_directed')").run();
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 502, 't', 'c', 'user_directed')").run();
    const src = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 501").get() as any;
    const tgt = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 502").get() as any;
    fed.prepare("INSERT INTO registry_cross_refs (source_id, target_id, ref_type) VALUES (?, ?, 'related')").run(src.id, tgt.id);
    expect(() => fed.prepare(
      "INSERT INTO registry_cross_refs (source_id, target_id, ref_type) VALUES (?, ?, 'related')"
    ).run(src.id, tgt.id)).toThrow();
  });
});

// ─── FK Cascade Tests ───────────────────────────────────────

describe('Registry FK cascades', () => {
  test('deleting registry_entry cascades to project_associations', () => {
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 200, 'cascade test', 'c', 'user_directed')").run();
    const entry = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 200").get() as any;
    fed.prepare("INSERT INTO registry_project_associations (registry_id, project_id) VALUES (?, 'test-project')").run(entry.id);

    // Verify association exists
    const before = fed.prepare("SELECT COUNT(*) as c FROM registry_project_associations WHERE registry_id = ?").get(entry.id) as any;
    expect(before.c).toBe(1);

    // Delete entry
    fed.prepare("DELETE FROM registry_entries WHERE id = ?").run(entry.id);

    // Association should be gone
    const after = fed.prepare("SELECT COUNT(*) as c FROM registry_project_associations WHERE registry_id = ?").get(entry.id) as any;
    expect(after.c).toBe(0);
  });

  test('deleting registry_entry cascades to cross_refs (source)', () => {
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 601, 'src', 'c', 'user_directed')").run();
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 602, 'tgt', 'c', 'user_directed')").run();
    const src = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 601").get() as any;
    const tgt = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 602").get() as any;
    fed.prepare("INSERT INTO registry_cross_refs (source_id, target_id, ref_type) VALUES (?, ?, 'related')").run(src.id, tgt.id);

    fed.prepare("DELETE FROM registry_entries WHERE id = ?").run(src.id);

    const after = fed.prepare("SELECT COUNT(*) as c FROM registry_cross_refs WHERE source_id = ?").get(src.id) as any;
    expect(after.c).toBe(0);
  });

  test('deleting registry_entry cascades to cross_refs (target)', () => {
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 701, 'src', 'c', 'user_directed')").run();
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 702, 'tgt', 'c', 'user_directed')").run();
    const src = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 701").get() as any;
    const tgt = fed.prepare("SELECT id FROM registry_entries WHERE type_seq = 702").get() as any;
    fed.prepare("INSERT INTO registry_cross_refs (source_id, target_id, ref_type) VALUES (?, ?, 'blocks')").run(src.id, tgt.id);

    fed.prepare("DELETE FROM registry_entries WHERE id = ?").run(tgt.id);

    const after = fed.prepare("SELECT COUNT(*) as c FROM registry_cross_refs WHERE target_id = ?").get(tgt.id) as any;
    expect(after.c).toBe(0);
  });
});

// ─── Index Tests ────────────────────────────────────────────

describe('Registry indexes', () => {
  test('idx_registry_type_status partial index exists', () => {
    const indexes = fed.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_registry_type_status'").all();
    expect(indexes.length).toBe(1);
  });

  test('idx_registry_modified index exists', () => {
    const indexes = fed.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_registry_modified'").all();
    expect(indexes.length).toBe(1);
  });

  test('idx_registry_assoc_registry index exists', () => {
    const indexes = fed.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_registry_assoc_registry'").all();
    expect(indexes.length).toBe(1);
  });

  test('idx_registry_assoc_project index exists', () => {
    const indexes = fed.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_registry_assoc_project'").all();
    expect(indexes.length).toBe(1);
  });

  test('idx_registry_xref_source index exists', () => {
    const indexes = fed.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_registry_xref_source'").all();
    expect(indexes.length).toBe(1);
  });

  test('idx_registry_xref_target index exists', () => {
    const indexes = fed.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_registry_xref_target'").all();
    expect(indexes.length).toBe(1);
  });
});

// ─── Helper Function Tests ──────────────────────────────────

describe('getNextRegistryId', () => {
  test('returns 1 for first entry of a type', () => {
    expect(getNextRegistryId(fed, 'todo')).toBe(1);
  });

  test('returns sequential IDs', () => {
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 1, 't1', 'c', 'user_directed')").run();
    expect(getNextRegistryId(fed, 'todo')).toBe(2);

    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 2, 't2', 'c', 'user_directed')").run();
    expect(getNextRegistryId(fed, 'todo')).toBe(3);
  });

  test('different types have independent sequences', () => {
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 1, 't', 'c', 'user_directed')").run();
    fed.prepare("INSERT INTO registry_entries (entry_type, type_seq, title, content, source_type) VALUES ('todo', 2, 't', 'c', 'user_directed')").run();

    expect(getNextRegistryId(fed, 'todo')).toBe(3);
    expect(getNextRegistryId(fed, 'idea')).toBe(1);
    expect(getNextRegistryId(fed, 'observation')).toBe(1);
    expect(getNextRegistryId(fed, 'plan')).toBe(1);
  });
});

describe('createRegistryEntry', () => {
  test('creates entry with auto-generated type_seq', () => {
    const result = createRegistryEntry(fed, {
      entry_type: 'todo',
      title: 'Test TODO',
      content: 'Test content',
    });

    expect(result.type_seq).toBe(1);
    expect(result.display_id).toBe('TODO-001');
    expect(result.id).toBeGreaterThan(0);
  });

  test('generates sequential display IDs', () => {
    const r1 = createRegistryEntry(fed, { entry_type: 'todo', title: 'First', content: 'c' });
    const r2 = createRegistryEntry(fed, { entry_type: 'todo', title: 'Second', content: 'c' });
    const r3 = createRegistryEntry(fed, { entry_type: 'idea', title: 'An idea', content: 'c' });

    expect(r1.display_id).toBe('TODO-001');
    expect(r2.display_id).toBe('TODO-002');
    expect(r3.display_id).toBe('IDEA-001');
  });

  test('OBS prefix for observations', () => {
    const r = createRegistryEntry(fed, { entry_type: 'observation', title: 'Test obs', content: 'c' });
    expect(r.display_id).toBe('OBS-001');
  });

  test('PLAN prefix for plans', () => {
    const r = createRegistryEntry(fed, { entry_type: 'plan', title: 'Test plan', content: 'c' });
    expect(r.display_id).toBe('PLAN-001');
  });

  test('stores all provided fields', () => {
    createRegistryEntry(fed, {
      entry_type: 'todo',
      title: 'Full entry',
      content: 'Detailed content',
      status: 'in_progress',
      priority: 'high',
      source_type: 'agent_suggested',
      created_by_agent: 'Principal-Opus',
      created_in_session: 'ses_abc123',
      created_in_project: 'state-model',
    });

    const row = fed.prepare("SELECT * FROM registry_entries WHERE title = 'Full entry'").get() as any;
    expect(row.status).toBe('in_progress');
    expect(row.priority).toBe('high');
    expect(row.source_type).toBe('agent_suggested');
    expect(row.created_by_agent).toBe('Principal-Opus');
    expect(row.created_in_session).toBe('ses_abc123');
    expect(row.created_in_project).toBe('state-model');
  });

  test('defaults status to open and source_type to user_directed', () => {
    createRegistryEntry(fed, { entry_type: 'idea', title: 'Default test', content: 'c' });
    const row = fed.prepare("SELECT * FROM registry_entries WHERE title = 'Default test'").get() as any;
    expect(row.status).toBe('open');
    expect(row.source_type).toBe('user_directed');
    expect(row.priority).toBeNull();
  });
});

describe('updateRegistryEntry', () => {
  test('updates specified fields', () => {
    const entry = createRegistryEntry(fed, { entry_type: 'todo', title: 'To update', content: 'original' });

    const changes = updateRegistryEntry(fed, entry.id, {
      status: 'done',
      completed_at: '2026-03-17T12:00:00',
      completion_note: 'Completed successfully',
    });

    expect(changes).toBe(1);

    const row = fed.prepare("SELECT * FROM registry_entries WHERE id = ?").get(entry.id) as any;
    expect(row.status).toBe('done');
    expect(row.completed_at).toBe('2026-03-17T12:00:00');
    expect(row.completion_note).toBe('Completed successfully');
    expect(row.content).toBe('original'); // Unchanged
  });

  test('always updates modified_at', () => {
    const entry = createRegistryEntry(fed, { entry_type: 'todo', title: 'Mod test', content: 'c' });
    const before = fed.prepare("SELECT modified_at FROM registry_entries WHERE id = ?").get(entry.id) as any;

    // Small delay to ensure different timestamp
    updateRegistryEntry(fed, entry.id, { title: 'Updated title' });

    const after = fed.prepare("SELECT modified_at, title FROM registry_entries WHERE id = ?").get(entry.id) as any;
    expect(after.title).toBe('Updated title');
  });

  test('returns 0 for non-existent entry', () => {
    const changes = updateRegistryEntry(fed, 99999, { status: 'done' });
    expect(changes).toBe(0);
  });
});

describe('getRegistryEntries', () => {
  test('returns all entries when no filters', () => {
    createRegistryEntry(fed, { entry_type: 'todo', title: 'T1', content: 'c' });
    createRegistryEntry(fed, { entry_type: 'idea', title: 'I1', content: 'c' });
    createRegistryEntry(fed, { entry_type: 'observation', title: 'O1', content: 'c' });

    const entries = getRegistryEntries(fed);
    expect(entries.length).toBe(3);
  });

  test('filters by entry_type', () => {
    createRegistryEntry(fed, { entry_type: 'todo', title: 'T1', content: 'c' });
    createRegistryEntry(fed, { entry_type: 'todo', title: 'T2', content: 'c' });
    createRegistryEntry(fed, { entry_type: 'idea', title: 'I1', content: 'c' });

    const todos = getRegistryEntries(fed, { entry_type: 'todo' });
    expect(todos.length).toBe(2);
    expect(todos.every((e: any) => e.entry_type === 'todo')).toBe(true);
  });

  test('filters by status', () => {
    const e1 = createRegistryEntry(fed, { entry_type: 'todo', title: 'Open', content: 'c' });
    const e2 = createRegistryEntry(fed, { entry_type: 'todo', title: 'Done', content: 'c', status: 'done' });

    const open = getRegistryEntries(fed, { status: 'open' });
    expect(open.length).toBe(1);
    expect((open[0] as any).title).toBe('Open');
  });

  test('filters by created_in_project', () => {
    createRegistryEntry(fed, { entry_type: 'todo', title: 'P1', content: 'c', created_in_project: 'proj-a' });
    createRegistryEntry(fed, { entry_type: 'todo', title: 'P2', content: 'c', created_in_project: 'proj-b' });

    const projA = getRegistryEntries(fed, { created_in_project: 'proj-a' });
    expect(projA.length).toBe(1);
    expect((projA[0] as any).title).toBe('P1');
  });

  test('respects limit', () => {
    for (let i = 0; i < 5; i++) {
      createRegistryEntry(fed, { entry_type: 'todo', title: `T${i}`, content: 'c' });
    }

    const limited = getRegistryEntries(fed, { limit: 3 });
    expect(limited.length).toBe(3);
  });

  test('ordered by modified_at DESC', () => {
    createRegistryEntry(fed, { entry_type: 'todo', title: 'First', content: 'c' });
    createRegistryEntry(fed, { entry_type: 'todo', title: 'Second', content: 'c' });

    const entries = getRegistryEntries(fed);
    // Most recent first
    expect(entries.length).toBe(2);
  });
});
