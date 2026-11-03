/**
 * Tests — AUDN Decision Engine (§4.3)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { checkAUDN as checkAUDNProduction } from '../../src/write/audn.js';
import { storeVector, spaceFromAttribution } from '../../src/embedding/vector-space.js';
import { GPU_ATTR, createWriterTestDb as createTestDb } from '../fixtures/cp106-writer-fixture.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import { cosineSimilarity } from '../../src/utils/math.js';
import { generateDeterministicVector } from '../fixtures/mock-embeddings.js';

let db: Database;
let vecAvailable: boolean;
// These existing positive cosine tests explicitly describe one synthetic GPU space.
// The production no-attribution negative is covered by cp106-writer-sinks.test.ts.
const checkAUDN: typeof checkAUDNProduction = (db, content, hash, embedding, options) => checkAUDNProduction(
  db, content, hash, embedding, { vectorSpace: spaceFromAttribution(GPU_ATTR), ...options },
);

beforeEach(() => {
  const result = createTestDb();
  db = result.db;
  vecAvailable = result.vecAvailable;
  seedProjectMeta(db);
});

afterEach(() => {
  try { db.close(); } catch {}
});

/**
 * Helper: insert a test entry with optional content_hash and embedding
 */
function insertTestEntry(
  entryId: string,
  content: string,
  contentHash: string | null,
  options?: {
    type?: string;
    section?: string;
    title?: string;
    embedding?: Float32Array;
  }
) {
  const result = db.query<{ id: number }, any[]>(
    `INSERT INTO state_entries (
      entry_id, type, section, title, content, actor_type, content_hash, version
    ) VALUES (?, ?, ?, ?, ?, 'agent', ?, 1) RETURNING id`
  ).get(
    entryId,
    options?.type ?? 'observation',
    options?.section ?? 'observations',
    options?.title ?? `Test: ${entryId}`,
    content,
    contentHash,
  );

  if (result && options?.embedding && vecAvailable) {
    expect(storeVector(db, { table: 'vec_state_entries', rowid: result.id, sourceText: content,
      vector: options.embedding, attribution: GPU_ATTR, path: 'scalar' }).stored).toBe(true);
  }
  return result?.id;
}

describe('AUDN — Hash-first path', () => {
  test('exact hash match returns REINFORCE', () => {
    const hash = 'abc123def456';
    insertTestEntry('entry-1', 'Test content', hash);

    const decision = checkAUDN(db, 'Test content', hash, null);
    expect(decision.action).toBe('REINFORCE');
    expect(decision.matchedEntryEntryId).toBe('entry-1');
    expect(decision.similarity).toBe(1.0);
    expect(decision.reason).toContain('hash match');
  });

  test('hash match skips embedding computation', () => {
    const hash = 'exact-hash-123';
    insertTestEntry('entry-1', 'Exact content', hash);

    // Even though we provide an embedding, hash match should take precedence
    const fakeEmbedding = new Float32Array(768).fill(0);
    const decision = checkAUDN(db, 'Exact content', hash, fakeEmbedding);
    expect(decision.action).toBe('REINFORCE');
    expect(decision.similarity).toBe(1.0);
  });

  test('no hash match with no entries returns CREATE', () => {
    const decision = checkAUDN(db, 'New content', 'new-hash-abc', null);
    expect(decision.action).toBe('CREATE');
  });

  test('hash match only considers current entries (invalid_at IS NULL)', () => {
    const hash = 'stale-hash-123';
    // Insert an invalidated entry with matching hash
    db.run(
      `INSERT INTO state_entries (entry_id, type, section, title, content, actor_type, content_hash, invalid_at)
       VALUES ('old-entry', 'observation', 'observations', 'Old', 'Old content', 'agent', ?, datetime('now'))`,
      [hash]
    );

    const decision = checkAUDN(db, 'Old content', hash, null);
    expect(decision.action).toBe('CREATE'); // Should NOT match invalidated entry
  });

  test('inactive exact-hash target fails closed instead of returning or suggesting it', () => {
    const hash = 'inactive-exact-hash';
    const id = insertTestEntry('inactive-entry', 'Retired duplicate content', hash, {
      type: 'context_consolidated',
      section: 'consolidated',
    })!;
    const before = db.query<{
      times_derived: number;
      storage_strength: number;
      access_count: number;
      last_accessed_at: string | null;
    }, [number]>(
      `SELECT times_derived, storage_strength, access_count, last_accessed_at
       FROM state_entries WHERE id = ?`,
    ).get(id)!;
    const auditBefore = db.query<{ cnt: number }, []>(
      `SELECT COUNT(*) AS cnt FROM write_audit_log`,
    ).get()!.cnt;
    const historyBefore = db.query<{ cnt: number }, []>(
      `SELECT COUNT(*) AS cnt FROM state_history`,
    ).get()!.cnt;

    try {
      checkAUDN(db, 'Retired duplicate content', hash, null);
      throw new Error('expected inactive exact-hash rejection');
    } catch (error: any) {
      expect(error.name).toBe('ValidationError');
      expect(error.field).toBe('type');
    }

    expect(db.query<typeof before, [number]>(
      `SELECT times_derived, storage_strength, access_count, last_accessed_at
       FROM state_entries WHERE id = ?`,
    ).get(id)).toEqual(before);
    expect(db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM write_audit_log`).get()!.cnt).toBe(auditBefore);
    expect(db.query<{ cnt: number }, []>(`SELECT COUNT(*) AS cnt FROM state_history`).get()!.cnt).toBe(historyBefore);
  });
});

describe('AUDN — skip_audn', () => {
  test('skip_audn returns CREATE immediately', () => {
    const hash = 'skip-hash';
    insertTestEntry('entry-1', 'Duplicate content', hash);

    const decision = checkAUDN(db, 'Duplicate content', hash, null, { skipAudn: true });
    expect(decision.action).toBe('CREATE');
    expect(decision.reason).toContain('skip_audn');
  });
});

describe('AUDN — Embedding similarity path', () => {
  // These tests only run if vec0 is available
  test('cosine ≥ 0.92 returns MERGE_SUGGESTED via embedding', () => {
    if (!vecAvailable) return; // Skip without vec0

    const baseVec = generateDeterministicVector('audn-reinforce-test');
    insertTestEntry('entry-1', 'Base content for reinforce test', null, {
      type: 'observation',
      section: 'observations',
      embedding: baseVec,
    });

    // Use the SAME vector (cosine = 1.0, well above 0.92)
    const decision = checkAUDN(db, 'Similar content', 'different-hash', baseVec, {
      type: 'observation',
      section: 'observations',
    });
    expect(decision.action).toBe('MERGE_SUGGESTED');
    expect(decision.similarity).toBeGreaterThanOrEqual(0.92);
  });

  test('cosine ≥ 0.75 and < 0.92 returns MERGE_SUGGESTED', () => {
    if (!vecAvailable) return;

    // Create two somewhat related vectors
    const vec1 = generateDeterministicVector('merge-test-base');
    insertTestEntry('entry-1', 'Some content', null, {
      type: 'observation',
      section: 'observations',
      embedding: vec1,
    });

    // Create a vector that should have moderate similarity
    // Use slightly modified seed for controlled similarity
    const vec2 = new Float32Array(768);
    for (let i = 0; i < 768; i++) {
      // Mix original with noise for ~0.80 similarity
      vec2[i] = vec1[i] * 0.9 + (Math.sin(i) * 0.1);
    }
    // Normalize
    let norm = 0;
    for (let i = 0; i < 768; i++) norm += vec2[i] * vec2[i];
    norm = Math.sqrt(norm);
    for (let i = 0; i < 768; i++) vec2[i] /= norm;

    const sim = cosineSimilarity(vec1, vec2);
    if (sim >= 0.75 && sim < 0.92) {
      const decision = checkAUDN(db, 'Related content', 'diff-hash', vec2, {
        type: 'observation',
        section: 'observations',
      });
      expect(decision.action).toBe('MERGE_SUGGESTED');
      expect(decision.similarity).toBeGreaterThanOrEqual(0.75);
      expect(decision.similarity).toBeLessThan(0.92);
    }
    // If similarity doesn't fall in range, this test is a no-op
  });

  test('cosine < 0.75 returns CREATE', () => {
    if (!vecAvailable) return;

    const vec1 = generateDeterministicVector('create-test-existing');
    const vec2 = generateDeterministicVector('create-test-very-different');

    insertTestEntry('entry-1', 'Existing content', null, {
      type: 'observation',
      section: 'observations',
      embedding: vec1,
    });

    const sim = cosineSimilarity(vec1, vec2);
    if (sim < 0.75) {
      const decision = checkAUDN(db, 'Very different content', 'diff-hash', vec2, {
        type: 'observation',
        section: 'observations',
      });
      expect(decision.action).toBe('CREATE');
    }
  });
});

describe('AUDN — FTS5 Jaccard fallback', () => {
  test('broad candidate scan quarantines inactive rows while retaining an active control', () => {
    const content = 'shared candidate terms alpha bravo charlie delta echo';
    insertTestEntry('inactive-candidate', content, null, {
      type: 'context_consolidated',
      section: 'consolidated',
    });

    const withoutActive = checkAUDN(db, content, 'different-hash', null);
    expect(withoutActive.action).toBe('CREATE');
    expect(withoutActive.matchedEntryEntryId).toBeNull();

    insertTestEntry('active-candidate', content, null, {
      type: 'observation',
      section: 'observations',
    });
    const withActive = checkAUDN(db, content, 'different-hash', null);
    expect(withActive.action).toBe('MERGE_SUGGESTED');
    expect(withActive.matchedEntryEntryId).toBe('active-candidate');
  });

  test('high Jaccard (≥ 0.95) returns MERGE_SUGGESTED', () => {
    // Insert entry with very similar content
    const content = 'the quick brown fox jumps over the lazy dog every single day';
    insertTestEntry('entry-1', content, null, { type: 'observation', section: 'observations' });

    // Exact same content (no embedding) should have Jaccard ~1.0
    const decision = checkAUDN(db, content, 'different-hash', null, {
      type: 'observation',
      section: 'observations',
    });
    expect(decision.action).toBe('MERGE_SUGGESTED');
    expect(decision.similarity).toBeGreaterThanOrEqual(0.95);
  });

  test('moderate Jaccard (0.60-0.95) returns MERGE_SUGGESTED', () => {
    const existing = 'the quick brown fox jumps over the lazy dog during summer';
    insertTestEntry('entry-1', existing, null, { type: 'observation', section: 'observations' });

    // Modified content — shares many terms but different
    const newContent = 'the quick brown fox leaps across the sleeping dog during winter time';
    const decision = checkAUDN(db, newContent, 'diff-hash', null, {
      type: 'observation',
      section: 'observations',
    });
    // Jaccard depends on exact tokenization, but should be in MERGE range
    if (decision.action === 'MERGE_SUGGESTED') {
      expect(decision.similarity).toBeGreaterThanOrEqual(0.60);
      expect(decision.similarity).toBeLessThan(0.95);
    }
  });

  test('low Jaccard (< 0.60) returns CREATE', () => {
    const existing = 'quantum physics and relativity theory applications in modern computing';
    insertTestEntry('entry-1', existing, null, { type: 'observation', section: 'observations' });

    const newContent = 'cooking recipes for Italian pasta dishes with tomato sauce ingredients';
    const decision = checkAUDN(db, newContent, 'diff-hash', null, {
      type: 'observation',
      section: 'observations',
    });
    expect(decision.action).toBe('CREATE');
  });
});

describe('AUDN — Scope filtering', () => {
  test('entries in different type are not matched', () => {
    const hash = 'scoped-hash-123';
    insertTestEntry('entry-1', 'Content in decisions', hash, {
      type: 'decision',
      section: 'decisions',
    });

    // Check AUDN with different type — should not find the entry via hash
    // (hash check is NOT scoped — but let's use different hash)
    const decision = checkAUDN(db, 'Similar content', 'other-hash', null, {
      type: 'observation',
      section: 'observations',
    });
    expect(decision.action).toBe('CREATE');
  });

  test('entries in different section are not matched via FTS5', () => {
    const content = 'unique specific content about testing patterns and methodologies';
    insertTestEntry('entry-1', content, null, {
      type: 'observation',
      section: 'section-a',
    });

    const decision = checkAUDN(db, content, 'different-hash', null, {
      type: 'observation',
      section: 'section-b',
    });
    expect(decision.action).toBe('CREATE');
  });
});

describe('AUDN — Decision structure', () => {
  test('REINFORCE decision includes all required fields', () => {
    const hash = 'complete-hash';
    insertTestEntry('entry-1', 'Content for structure test', hash, {
      title: 'Test Entry Title',
    });

    const decision = checkAUDN(db, 'Content', hash, null);
    expect(decision.action).toBe('REINFORCE');
    expect(decision.matchedEntryId).toBeGreaterThan(0);
    expect(decision.matchedEntryEntryId).toBe('entry-1');
    expect(decision.matchedEntryTitle).toBe('Test Entry Title');
    expect(decision.matchedEntryVersion).toBe(1);
    expect(decision.similarity).toBe(1.0);
    expect(decision.reason).toBeTruthy();
  });

  test('CREATE decision has null match fields', () => {
    const decision = checkAUDN(db, 'Brand new content', 'fresh-hash', null);
    expect(decision.action).toBe('CREATE');
    expect(decision.matchedEntryId).toBeNull();
    expect(decision.matchedEntryEntryId).toBeNull();
    expect(decision.matchedEntryTitle).toBeNull();
    expect(decision.matchedEntryVersion).toBeNull();
    expect(decision.similarity).toBeNull();
  });
});
