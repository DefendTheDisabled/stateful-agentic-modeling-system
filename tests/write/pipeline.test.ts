/**
 * Tests — Write Processing Pipeline (§4.2)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { processWritePipeline, deriveSection, deriveTitle, deriveInjectionPriority, generateCompactSummary, computeSHA256 } from '../../src/write/pipeline.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { getState } from '../../src/read/tools.js';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { normalizeForHashing } from '../../src/injection/anti-feedback.js';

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

// ─── Helper functions tests ─────────────────────────────────

describe('deriveSection', () => {
  test('maps type to section', () => {
    expect(deriveSection('constraint')).toBe('constraints');
    expect(deriveSection('decision')).toBe('decisions');
    expect(deriveSection('observation')).toBe('observations');
    expect(deriveSection('todo')).toBe('todos');
    expect(deriveSection('working_model')).toBe('working-model');
    expect(deriveSection('project_state')).toBe('project-state');
    expect(deriveSection('agent_state')).toBe('agent-state');
    expect(deriveSection('guide')).toBe('guides');
    expect(deriveSection('context_consolidated')).toBe('consolidated');
  });
});

describe('deriveTitle', () => {
  test('uses first line of content', () => {
    expect(deriveTitle('First line\nSecond line')).toBe('First line');
  });

  test('truncates to 120 chars', () => {
    const longLine = 'A'.repeat(150);
    expect(deriveTitle(longLine).length).toBe(120);
  });

  test('trims whitespace', () => {
    expect(deriveTitle('  trimmed  \nnext')).toBe('trimmed');
  });
});

describe('deriveInjectionPriority', () => {
  test('constraint → ALWAYS_LOADED', () => {
    expect(deriveInjectionPriority('constraint', 'constraints')).toBe('ALWAYS_LOADED');
  });

  test('working_model summary → ALWAYS_LOADED', () => {
    expect(deriveInjectionPriority('working_model', 'summary')).toBe('ALWAYS_LOADED');
  });

  test('project_state active_context → ALWAYS_LOADED', () => {
    expect(deriveInjectionPriority('project_state', 'active_context')).toBe('ALWAYS_LOADED');
  });

  test('observation → SEARCH_AVAILABLE', () => {
    expect(deriveInjectionPriority('observation', 'observations')).toBe('SEARCH_AVAILABLE');
  });
});

describe('generateCompactSummary', () => {
  test('short content returned as-is', () => {
    const short = 'This is short content.';
    expect(generateCompactSummary(short)).toBe(short);
  });

  test('long content truncated to first sentences within ~100 words', () => {
    // Create content that clearly exceeds 100 words
    const sentence1 = 'This is the first sentence about something important.';
    const sentence2 = 'This is the second sentence with more details about the topic.';
    // Each repetition adds ~4 words, 30 reps = ~120 extra words
    const filler = Array.from({ length: 30 }, (_, i) =>
      `Filler sentence number ${i + 1} adds words.`
    ).join(' ');
    const content = sentence1 + ' ' + sentence2 + ' ' + filler;
    const summary = generateCompactSummary(content);
    // Summary should be shorter than full content
    expect(summary.length).toBeLessThan(content.length);
    expect(summary).toContain('first sentence');
  });
});

describe('computeSHA256', () => {
  test('produces consistent hashes', async () => {
    const hash1 = await computeSHA256('test content');
    const hash2 = await computeSHA256('test content');
    expect(hash1).toBe(hash2);
  });

  test('different content produces different hashes', async () => {
    const hash1 = await computeSHA256('content A');
    const hash2 = await computeSHA256('content B');
    expect(hash1).not.toBe(hash2);
  });

  test('produces hex string', async () => {
    const hash = await computeSHA256('hello');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ─── Pipeline integration tests ─────────────────────────────

describe('processWritePipeline', () => {
  test('creates a new entry with required fields', async () => {
    const result = await processWritePipeline(db, {
      type: 'observation',
      content: 'Test observation about the project.',
    }, provider);

    expect(result.action).toBe('CREATE');
    expect(result.entry_id).toMatch(/^test-project:\d+$/);
    expect(result.similar_entry).toBeNull();
  });

  test('validates type is required', async () => {
    try {
      await processWritePipeline(db, { type: '' as any, content: 'test' }, provider);
      expect(true).toBe(false); // Should not reach
    } catch (err: any) {
      expect(err.name).toBe('ValidationError');
      expect(err.field).toBe('type');
    }
  });

  test('validates content is required', async () => {
    try {
      await processWritePipeline(db, { type: 'observation', content: '' }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('ValidationError');
      expect(err.field).toBe('content');
    }
  });

  test('sets section from type when not provided', async () => {
    await processWritePipeline(db, {
      type: 'decision',
      content: 'We decided to use TypeScript.',
    }, provider);

    const entry = db.query<{ section: string }, []>(
      `SELECT section FROM state_entries WHERE type = 'decision' ORDER BY id DESC LIMIT 1`
    ).get();
    expect(entry?.section).toBe('decisions');
  });

  test('auto-derives title from first line', async () => {
    await processWritePipeline(db, {
      type: 'observation',
      content: 'Key insight about performance\nMore details here.',
    }, provider);

    const entry = db.query<{ title: string }, []>(
      `SELECT title FROM state_entries ORDER BY id DESC LIMIT 1`
    ).get();
    expect(entry?.title).toBe('Key insight about performance');
  });

  test('auto-sets foundational for constraint type (HM-02-005)', async () => {
    await processWritePipeline(db, {
      type: 'constraint',
      content: 'Must complete by deadline.',
    }, provider);

    const entry = db.query<{ foundational: number }, []>(
      `SELECT foundational FROM state_entries WHERE type = 'constraint' ORDER BY id DESC LIMIT 1`
    ).get();
    expect(entry?.foundational).toBe(1);
  });

  test('auto-sets foundational for project_state type', async () => {
    await processWritePipeline(db, {
      type: 'project_state',
      content: 'Current project phase: development.',
    }, provider);

    const entry = db.query<{ foundational: number }, []>(
      `SELECT foundational FROM state_entries WHERE type = 'project_state' ORDER BY id DESC LIMIT 1`
    ).get();
    expect(entry?.foundational).toBe(1);
  });

  test('does NOT auto-set foundational for working_model', async () => {
    await processWritePipeline(db, {
      type: 'working_model',
      content: 'Speculative hypothesis about architecture.',
    }, provider);

    const entry = db.query<{ foundational: number }, []>(
      `SELECT foundational FROM state_entries WHERE type = 'working_model' ORDER BY id DESC LIMIT 1`
    ).get();
    expect(entry?.foundational).toBe(0);
  });

  test('computes content_hash', async () => {
    await processWritePipeline(db, {
      type: 'observation',
      content: 'Hashable content.',
    }, provider);

    const entry = db.query<{ content_hash: string | null }, []>(
      `SELECT content_hash FROM state_entries ORDER BY id DESC LIMIT 1`
    ).get();
    expect(entry?.content_hash).toBeTruthy();
    expect(entry?.content_hash?.length).toBe(64); // SHA-256 hex
  });

  test('generates compact_summary (HM-02-008)', async () => {
    await processWritePipeline(db, {
      type: 'observation',
      content: 'This is the first sentence. This is the second sentence. More content follows here.',
    }, provider);

    const entry = db.query<{ compact_summary: string | null }, []>(
      `SELECT compact_summary FROM state_entries ORDER BY id DESC LIMIT 1`
    ).get();
    expect(entry?.compact_summary).toBeTruthy();
  });

  test('computes estimated_tokens', async () => {
    const content = 'A'.repeat(400); // 400 chars → ~100 tokens
    await processWritePipeline(db, { type: 'observation', content }, provider);

    const entry = db.query<{ estimated_tokens: number | null }, []>(
      `SELECT estimated_tokens FROM state_entries ORDER BY id DESC LIMIT 1`
    ).get();
    expect(entry?.estimated_tokens).toBe(100);
  });

  test('records state_history WRITE entry', async () => {
    await processWritePipeline(db, {
      type: 'observation',
      content: 'History test content.',
    }, provider);

    const entry = db.query<{ id: number }, []>(
      `SELECT id FROM state_entries ORDER BY id DESC LIMIT 1`
    ).get();

    const history = db.query<{ action: string; field_changed: string }, [number]>(
      `SELECT action, field_changed FROM state_history WHERE state_entry_id = ?`
    ).all(entry!.id);

    expect(history.length).toBeGreaterThanOrEqual(1);
    expect(history[0].action).toBe('WRITE');
    expect(history[0].field_changed).toBe('content');
  });

  test('records write_audit_log entry', async () => {
    await processWritePipeline(db, {
      type: 'observation',
      content: 'Audit log test.',
    }, provider);

    const audit = db.query<{ action: string; decision_reason: string }, []>(
      `SELECT action, decision_reason FROM write_audit_log ORDER BY id DESC LIMIT 1`
    ).get();
    expect(audit?.action).toBe('CREATE');
  });

  test('hash-first REINFORCE — duplicate content skips embedding (HM-02-002)', async () => {
    // Write first entry
    await processWritePipeline(db, {
      type: 'observation',
      content: 'Exact duplicate content for reinforce test.',
    }, provider);

    // Reset call tracking
    provider.embedDocumentCalls = [];

    // Write same content again — should REINFORCE via hash
    const result = await processWritePipeline(db, {
      type: 'observation',
      content: 'Exact duplicate content for reinforce test.',
    }, provider);

    expect(result.action).toBe('REINFORCE');
    // Embedding should NOT have been computed for the duplicate
    expect(provider.embedDocumentCalls).toHaveLength(0);
  });

  test('REINFORCE updates times_derived and storage_strength', async () => {
    // Write first entry
    await processWritePipeline(db, {
      type: 'observation',
      content: 'Content for reinforce counter test.',
    }, provider);

    const before = db.query<{ times_derived: number; storage_strength: number; access_count: number }, []>(
      `SELECT times_derived, storage_strength, access_count FROM state_entries ORDER BY id DESC LIMIT 1`
    ).get();

    // Write duplicate — triggers REINFORCE
    await processWritePipeline(db, {
      type: 'observation',
      content: 'Content for reinforce counter test.',
    }, provider);

    const after = db.query<{ times_derived: number; storage_strength: number; access_count: number }, []>(
      `SELECT times_derived, storage_strength, access_count FROM state_entries ORDER BY id ASC LIMIT 1`
    ).get();

    expect(after!.times_derived).toBe(before!.times_derived + 1);
    expect(after!.storage_strength).toBeGreaterThan(before!.storage_strength);
    expect(after!.access_count).toBe(before!.access_count + 1);
  });

  test('skip_audn creates entry even with duplicate content', async () => {
    await processWritePipeline(db, {
      type: 'observation',
      content: 'Intentionally duplicate content.',
    }, provider);

    const result = await processWritePipeline(db, {
      type: 'observation',
      content: 'Intentionally duplicate content.',
      skip_audn: true,
    }, provider);

    expect(result.action).toBe('CREATE');

    // Should now have 2 entries
    const count = db.query<{ cnt: number }, []>(
      `SELECT COUNT(*) as cnt FROM state_entries WHERE type = 'observation'`
    ).get();
    expect(count?.cnt).toBe(2);
  });

  test('source_entry_id records lineage and provenance walk', async () => {
    const source = await processWritePipeline(db, {
      type: 'working_model',
      content: 'Monolith source with several distinct concepts to split.',
    }, provider);

    const fragment = await processWritePipeline(db, {
      type: 'working_model',
      content: 'Focused fragment from the monolith source.',
      source_entry_id: source.entry_id,
      skip_audn: true,
    }, provider);

    const lineage = db.query<{ contribution_type: string; source_entry_id: string; synthesized_entry_id: string }, [string]>(
      `SELECT sl.contribution_type, src.entry_id AS source_entry_id, synth.entry_id AS synthesized_entry_id
       FROM state_lineage sl
       JOIN state_entries src ON src.id = sl.source_state_entry_id
       JOIN state_entries synth ON synth.id = sl.synthesized_state_entry_id
       WHERE synth.entry_id = ?`
    ).get(fragment.entry_id);

    expect(lineage).toBeDefined();
    expect(lineage!.source_entry_id).toBe(source.entry_id);
    expect(lineage!.synthesized_entry_id).toBe(fragment.entry_id);
    expect(lineage!.contribution_type).toBe('primary');

    const state = getState(db, { entry_ids: [fragment.entry_id], include_lineage: true });
    expect(state.entries[0].lineage).toEqual([{ source_entry_id: source.entry_id, contribution_type: 'primary' }]);
  });

  test('omitting source_entry_id creates no lineage', async () => {
    const result = await processWritePipeline(db, {
      type: 'observation',
      content: 'Standalone entry without split provenance.',
    }, provider);

    const count = db.query<{ cnt: number }, [string]>(
      `SELECT COUNT(*) AS cnt
       FROM state_lineage sl
       JOIN state_entries se ON se.id = sl.synthesized_state_entry_id
       WHERE se.entry_id = ?`
    ).get(result.entry_id);
    expect(count!.cnt).toBe(0);
  });

  test('source_entry_id supports one-to-many active split fan-out', async () => {
    const source = await processWritePipeline(db, {
      type: 'working_model',
      content: 'Active monolith source that remains queryable during split.',
    }, provider);

    const fragments = [];
    for (const content of ['First focused atom.', 'Second focused atom.', 'Third focused atom.']) {
      fragments.push(await processWritePipeline(db, {
        type: 'working_model',
        content,
        source_entry_id: source.entry_id,
        skip_audn: true,
      }, provider));
    }

    const sourceRow = db.query<{ id: number; invalid_at: string | null }, [string]>(
      `SELECT id, invalid_at FROM state_entries WHERE entry_id = ?`
    ).get(source.entry_id)!;
    const rows = db.query<{ synthesized_entry_id: string; contribution_type: string }, [number]>(
      `SELECT se.entry_id AS synthesized_entry_id, sl.contribution_type
       FROM state_lineage sl
       JOIN state_entries se ON se.id = sl.synthesized_state_entry_id
       WHERE sl.source_state_entry_id = ?
       ORDER BY se.entry_id`
    ).all(sourceRow.id);

    expect(sourceRow.invalid_at).toBeNull();
    expect(rows.map(r => r.synthesized_entry_id).sort()).toEqual(fragments.map(f => f.entry_id).sort());
    expect(rows.every(r => r.contribution_type === 'primary')).toBe(true);

    for (const fragment of fragments.slice(0, 2)) {
      const state = getState(db, { entry_ids: [fragment.entry_id], include_lineage: true });
      expect(state.entries[0].lineage[0].source_entry_id).toBe(source.entry_id);
    }

    const supersessionCount = db.query<{ cnt: number }, [number]>(
      `SELECT COUNT(*) AS cnt FROM state_entries WHERE supersedes_id = ?`
    ).get(sourceRow.id)!.cnt;
    expect(supersessionCount).toBe(0);
  });

  test('invalid source_entry_id fails without partial state', async () => {
    const entriesBefore = db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_entries`).get()!.cnt;
    const lineageBefore = db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_lineage`).get()!.cnt;

    try {
      await processWritePipeline(db, {
        type: 'observation',
        content: 'Should not be created when source is missing.',
        source_entry_id: 'missing-project:999',
        skip_audn: true,
      }, provider);
      expect(true).toBe(false);
    } catch (err: any) {
      expect(err.name).toBe('ValidationError');
      expect(err.field).toBe('source_entry_id');
    }

    expect(db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_entries`).get()!.cnt).toBe(entriesBefore);
    expect(db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_lineage`).get()!.cnt).toBe(lineageBefore);
  });

  test('source_entry_id accepts name-prefixed display id for UUID-stored entries', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    db.run(`INSERT INTO project_meta (key, value) VALUES ('project_uuid', ?)`, [uuid]);

    const source = await processWritePipeline(db, {
      type: 'working_model',
      content: 'UUID-backed monolith source.',
    }, provider);
    expect(source.entry_id.startsWith(`${uuid}:`)).toBe(true);

    const seq = source.entry_id.split(':')[1];
    const fragment = await processWritePipeline(db, {
      type: 'working_model',
      content: 'Fragment using displayed project-name prefix.',
      source_entry_id: `test-project:${seq}`,
      skip_audn: true,
    }, provider);

    const lineage = db.query<{ source_entry_id: string }, [string]>(
      `SELECT src.entry_id AS source_entry_id
       FROM state_lineage sl
       JOIN state_entries src ON src.id = sl.source_state_entry_id
       JOIN state_entries synth ON synth.id = sl.synthesized_state_entry_id
       WHERE synth.entry_id = ?`
    ).get(fragment.entry_id);
    expect(lineage!.source_entry_id).toBe(source.entry_id);
  });

  test('lineage insert failure rolls back the created entry', async () => {
    const source = await processWritePipeline(db, {
      type: 'working_model',
      content: 'Source for rollback test.',
    }, provider);
    const entriesBefore = db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_entries`).get()!.cnt;
    const lineageBefore = db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_lineage`).get()!.cnt;

    db.exec(`CREATE TRIGGER fail_lineage_insert AFTER INSERT ON state_lineage BEGIN SELECT RAISE(ABORT, 'fail lineage'); END;`);

    await expect(processWritePipeline(db, {
      type: 'working_model',
      content: 'Fragment whose lineage insert fails.',
      source_entry_id: source.entry_id,
      skip_audn: true,
    }, provider)).rejects.toThrow(/fail lineage/);

    expect(db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_entries`).get()!.cnt).toBe(entriesBefore);
    expect(db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_lineage`).get()!.cnt).toBe(lineageBefore);
  });

  test('source_entry_id records no lineage when AUDN returns REINFORCE', async () => {
    const source = await processWritePipeline(db, {
      type: 'observation',
      content: 'Exact duplicate source content for reinforce with lineage input.',
    }, provider);

    const result = await processWritePipeline(db, {
      type: 'observation',
      content: 'Exact duplicate source content for reinforce with lineage input.',
      source_entry_id: source.entry_id,
    }, provider);

    expect(result.action).toBe('REINFORCE');
    const lineageCount = db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_lineage`).get()!.cnt;
    const entryCount = db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_entries`).get()!.cnt;
    expect(lineageCount).toBe(0);
    expect(entryCount).toBe(1);
  });

  test('entry_id format is project_id:seq', async () => {
    const result = await processWritePipeline(db, {
      type: 'observation',
      content: 'Entry ID format test.',
    }, provider);

    expect(result.entry_id).toMatch(/^test-project:\d+$/);
  });

  test('entry_id sequence increments', async () => {
    const r1 = await processWritePipeline(db, { type: 'observation', content: 'First.' }, provider);
    const r2 = await processWritePipeline(db, { type: 'observation', content: 'Second.' }, provider);

    const seq1 = parseInt(r1.entry_id.split(':')[1], 10);
    const seq2 = parseInt(r2.entry_id.split(':')[1], 10);
    expect(seq2).toBe(seq1 + 1);
  });

  test('uses explicit title when provided', async () => {
    await processWritePipeline(db, {
      type: 'observation',
      content: 'Content body.',
      title: 'My Custom Title',
    }, provider);

    const entry = db.query<{ title: string }, []>(
      `SELECT title FROM state_entries ORDER BY id DESC LIMIT 1`
    ).get();
    expect(entry?.title).toBe('My Custom Title');
  });

  test('uses explicit section when provided', async () => {
    await processWritePipeline(db, {
      type: 'observation',
      content: 'Content body.',
      section: 'custom/section',
    }, provider);

    const entry = db.query<{ section: string }, []>(
      `SELECT section FROM state_entries ORDER BY id DESC LIMIT 1`
    ).get();
    expect(entry?.section).toBe('custom/section');
  });

  test('stores tags as JSON', async () => {
    await processWritePipeline(db, {
      type: 'observation',
      content: 'Tagged content.',
      tags: ['tag1', 'tag2'],
    }, provider);

    const entry = db.query<{ tags: string }, []>(
      `SELECT tags FROM state_entries ORDER BY id DESC LIMIT 1`
    ).get();
    expect(JSON.parse(entry!.tags)).toEqual(['tag1', 'tag2']);
  });

  test('FTS5 is searchable after insert', async () => {
    await processWritePipeline(db, {
      type: 'observation',
      content: 'Unique searchable xyzabc content for FTS5 test.',
    }, provider);

    const ftsResult = db.query<{ rowid: number }, []>(
      `SELECT rowid FROM state_entries_fts WHERE content MATCH 'xyzabc'`
    ).all();
    expect(ftsResult.length).toBe(1);
  });

  test('writes 3 entries → verify history, audit, FTS5, hash', async () => {
    const entries = [
      { type: 'observation' as const, content: 'First observation about testing.' },
      { type: 'decision' as const, content: 'Decision to use TypeScript for implementation.' },
      { type: 'constraint' as const, content: 'Constraint: must complete by March deadline.' },
    ];

    for (const e of entries) {
      await processWritePipeline(db, e, provider);
    }

    // Verify 3 entries exist
    const count = db.query<{ cnt: number }, []>(
      `SELECT COUNT(*) as cnt FROM state_entries`
    ).get();
    expect(count?.cnt).toBe(3);

    // Verify state_history has WRITE records for each
    const historyCount = db.query<{ cnt: number }, []>(
      `SELECT COUNT(*) as cnt FROM state_history WHERE action = 'WRITE'`
    ).get();
    expect(historyCount?.cnt).toBe(3);

    // Verify write_audit_log has CREATE records
    const auditCount = db.query<{ cnt: number }, []>(
      `SELECT COUNT(*) as cnt FROM write_audit_log WHERE action = 'CREATE'`
    ).get();
    expect(auditCount?.cnt).toBe(3);

    // Verify FTS5 searchable
    const ftsResults = db.query<{ rowid: number }, []>(
      `SELECT rowid FROM state_entries_fts WHERE content MATCH 'typescript'`
    ).all();
    expect(ftsResults.length).toBe(1);

    // Verify content_hash computed for all
    const hashCount = db.query<{ cnt: number }, []>(
      `SELECT COUNT(*) as cnt FROM state_entries WHERE content_hash IS NOT NULL`
    ).get();
    expect(hashCount?.cnt).toBe(3);
  });

  test('embedding timeout → graceful null, write still succeeds', async () => {
    provider.shouldReturnNull = true;

    const result = await processWritePipeline(db, {
      type: 'observation',
      content: 'Content when embedding unavailable.',
    }, provider);

    expect(result.action).toBe('CREATE');
    expect(result.entry_id).toBeTruthy();

    // Verify embedding_status column indicates pending (first-class column, not metadata)
    const entry = db.query<{ embedding_status: string }, []>(
      `SELECT embedding_status FROM state_entries ORDER BY id DESC LIMIT 1`
    ).get();
    expect(entry!.embedding_status).toBe('pending');
  });

  test('null embeddingProvider → write succeeds in FTS5-only mode', async () => {
    const result = await processWritePipeline(db, {
      type: 'observation',
      content: 'Content without any embedding provider.',
    }, null);

    expect(result.action).toBe('CREATE');
    expect(result.entry_id).toBeTruthy();
  });
});
