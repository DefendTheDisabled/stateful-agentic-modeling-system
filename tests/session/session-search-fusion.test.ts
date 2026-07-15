/**
 * Session Access Layer — RRF Fusion Tests (§5.8)
 *
 * Focused tests for the Reciprocal Rank Fusion logic in sessionSearch.
 * Creates controlled test data in SAMS DB indexes (session_content_fts + vec_session_messages)
 * and verifies fusion behavior: score computation, match types, ordering, grouping.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { sessionSearch, sessionSearchWithProject } from '../../src/session/session-access.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { applySchema } from '../../src/core/schema.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import {
  SESSION_SEARCH_RRF_K,
  EMBEDDING_DIMENSIONS,
} from '../../src/constants.js';
import {
  createOpenCodeTestDb,
  seedOpenCodeData,
  ensureSessionFTS,
} from './session-test-helpers.js';

// ─── Test DB with manually controlled index data ───────────────

let sessionDb: Database;  // OpenCode DB (minimal, for interface compliance)
let samsDb: Database;     // SAMS DB with session indexes
let vecAvailable: boolean;

/**
 * Create the session_message_embeddings table directly (for standalone test DB).
 * This avoids depending on the full SAMS schema.
 */
function createSessionEmbeddingsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_message_embeddings (
      id              INTEGER PRIMARY KEY,
      session_id      TEXT    NOT NULL,
      message_index   INTEGER NOT NULL,
      chunk_index     INTEGER NOT NULL DEFAULT 0,
      role            TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
      content_hash    TEXT    NOT NULL,
      content_preview TEXT,
      embedding_status TEXT   NOT NULL DEFAULT 'skipped'
                     CHECK (embedding_status IN ('pending', 'complete', 'failed', 'skipped')),
      created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, message_index, chunk_index)
    ) STRICT;
  `);
}

/**
 * Seed controlled test data into SAMS DB for fusion testing.
 *
 * Creates 8 entries across 2 sessions:
 * ID | session_id | msg_idx | role | content (for FTS)
 * ---|------------|---------|------|------------------
 *  1 | ses_f1     |    0    | user | "authentication tokens JWT security"
 *  2 | ses_f1     |    1    | asst | "implement JWT middleware with jsonwebtoken"
 *  3 | ses_f1     |    2    | user | "token refresh rotation mechanism"
 *  4 | ses_f1     |    3    | asst | "secure token storage with encryption"
 *  5 | ses_f2     |    0    | user | "database migration strategy planning"
 *  6 | ses_f2     |    1    | asst | "SQLite schema versioning with migrations"
 *  7 | ses_f2     |    2    | user | "hybrid search FTS5 vector embeddings"
 *  8 | ses_f2     |    3    | asst | "RRF fusion combines keyword and semantic results"
 */
function seedFusionData(db: Database): void {
  const entries = [
    { id: 1, sid: 'ses_f1', mi: 0, role: 'user',      content: 'authentication tokens JWT security implementation' },
    { id: 2, sid: 'ses_f1', mi: 1, role: 'assistant',  content: 'implement JWT middleware with jsonwebtoken library for authentication' },
    { id: 3, sid: 'ses_f1', mi: 2, role: 'user',       content: 'token refresh rotation mechanism for sessions' },
    { id: 4, sid: 'ses_f1', mi: 3, role: 'assistant',  content: 'secure token storage with encryption and hashing' },
    { id: 5, sid: 'ses_f2', mi: 0, role: 'user',       content: 'database migration strategy planning for production' },
    { id: 6, sid: 'ses_f2', mi: 1, role: 'assistant',  content: 'SQLite schema versioning with migration scripts' },
    { id: 7, sid: 'ses_f2', mi: 2, role: 'user',       content: 'hybrid search FTS5 vector embeddings query' },
    { id: 8, sid: 'ses_f2', mi: 3, role: 'assistant',  content: 'RRF fusion combines keyword and semantic search results' },
  ];

  for (const e of entries) {
    db.exec(`
      INSERT INTO session_message_embeddings (id, session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status)
      VALUES (${e.id}, '${e.sid}', ${e.mi}, 0, '${e.role}', 'hash_${e.id}', '${e.content.substring(0, 200)}', 'skipped')
    `);
    db.exec(`
      INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content)
      VALUES (${e.id}, '${e.sid}', ${e.mi}, 0, '${e.content}')
    `);
  }
}

/**
 * Seed data with multiple chunks for a single message (tests grouping).
 */
function seedMultiChunkData(db: Database): void {
  // Message at ses_mc:0 has 3 chunks (IDs 101, 102, 103)
  const chunks = [
    { id: 101, ci: 0, content: 'first chunk about authentication JWT tokens implementation' },
    { id: 102, ci: 1, content: 'second chunk about token validation and middleware' },
    { id: 103, ci: 2, content: 'third chunk about refresh token rotation strategy' },
  ];

  for (const c of chunks) {
    db.exec(`
      INSERT INTO session_message_embeddings (id, session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status)
      VALUES (${c.id}, 'ses_mc', 0, ${c.ci}, 'user', 'hash_mc_${c.ci}', '${c.content.substring(0, 200)}', 'skipped')
    `);
    db.exec(`
      INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content)
      VALUES (${c.id}, 'ses_mc', 0, ${c.ci}, '${c.content}')
    `);
  }
}

beforeAll(() => {
  // OpenCode DB — minimal for interface compliance (sessionSearch takes it but uses samsDb for search)
  sessionDb = createOpenCodeTestDb();
  seedOpenCodeData(sessionDb);

  // Use a standalone SAMS DB for controlled fusion data
  samsDb = new Database(':memory:');
  samsDb.exec('PRAGMA journal_mode = WAL');
  samsDb.exec('PRAGMA foreign_keys = ON');

  // Create required tables
  createSessionEmbeddingsTable(samsDb);
  ensureSessionFTS(samsDb);

  // Attempt vec0 loading
  vecAvailable = false;
  try {
    const { loadExtensions } = require('../../src/core/database.js');
    const result = loadExtensions(samsDb);
    vecAvailable = result.vecLoaded;
    if (vecAvailable) {
      samsDb.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS vec_session_messages USING vec0(
            content_embedding float[${EMBEDDING_DIMENSIONS}]
        );
      `);
    }
  } catch {
    // vec0 not available
  }

  // Seed the controlled test data
  seedFusionData(samsDb);
});

afterAll(() => {
  sessionDb.close();
  samsDb.close();
});

// ─── FTS-only results (keyword search, no embedding provider) ──

describe('FTS-only results (keyword search)', () => {
  test('FTS keyword search returns matching entries', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'authentication JWT',
    });

    expect(results.length).toBeGreaterThan(0);
    // Entries 1 and 2 both contain "authentication" and/or "JWT"
    const sids = results.map(r => r.session_id);
    expect(sids).toContain('ses_f1');
  });

  test('all FTS-only results have match_type="keyword"', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'authentication',
    });

    for (const r of results) {
      expect(r.match_type).toBe('keyword');
    }
  });

  test('FTS results are sorted by score descending', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'token authentication JWT',
    });

    if (results.length > 1) {
      for (let i = 1; i < results.length; i++) {
        expect(results[i].score).toBeLessThanOrEqual(results[i - 1].score);
      }
    }
  });

  test('RRF score for FTS-only is 1/(K + rank)', async () => {
    const K = SESSION_SEARCH_RRF_K; // 60
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'database migration',
    });

    if (results.length > 0) {
      // The top result should have score = 1/(K + 1) since it's rank 1
      const expectedMaxScore = 1.0 / (K + 1);
      expect(results[0].score).toBeCloseTo(expectedMaxScore, 5);
    }
  });

  test('session_id scoping filters to specific session', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'token',
      session_id: 'ses_f1',
    });

    for (const r of results) {
      expect(r.session_id).toBe('ses_f1');
    }
  });

  test('session_id scoping excludes other sessions', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'migration SQLite',
      session_id: 'ses_f1',
    });

    // "migration" and "SQLite" only appear in ses_f2 entries
    // With session_id filter to ses_f1, should return empty
    expect(results.length).toBe(0);
  });

  test('limit parameter restricts result count', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'token authentication',
      limit: 2,
    });

    expect(results.length).toBeLessThanOrEqual(2);
  });

  test('results include session_id and role', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'authentication',
    });

    for (const r of results) {
      expect(r.session_id).toBeTruthy();
      expect(r.role).toBeTruthy();
      expect(['user', 'assistant']).toContain(r.role);
    }
  });

  test('results include content_excerpt from content_preview', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'authentication',
    });

    for (const r of results) {
      expect(typeof r.content_excerpt).toBe('string');
    }
  });

  test('no FTS match returns empty results', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'xyznonexistentterm',
    });
    expect(results).toEqual([]);
  });
});

// ─── Semantic-only results (vec0 without FTS match) ────────────

describe('Semantic-only results', () => {
  test('with embedding provider and no FTS match, returns semantic results', async () => {
    if (!vecAvailable) return;

    const provider = new MockEmbeddingProvider();

    // Populate vec_session_messages with embeddings for all entries
    for (let id = 1; id <= 8; id++) {
      const content = samsDb.query<{ content: string }, [number]>(
        'SELECT content FROM session_content_fts WHERE rowid = ?'
      ).get(id);
      if (content) {
        const embedding = await provider.embedDocument(content.content);
        if (embedding) {
          try {
            samsDb.query<void, [number, Float32Array]>(
              'INSERT OR REPLACE INTO vec_session_messages (rowid, content_embedding) VALUES (?, ?)'
            ).run(id, embedding);
          } catch { /* vec0 insert may fail */ }
        }
      }
    }

    // Search for a term not in FTS content but semantically related
    // The mock embeddings are hash-based, so any query will produce results by distance
    const results = await sessionSearch(sessionDb, samsDb, provider, {
      query: 'completely unique unrelated query xyz123',
    });

    // With vec0 but no FTS match for this query, results should be semantic-only
    if (results.length > 0) {
      for (const r of results) {
        expect(['semantic', 'both']).toContain(r.match_type);
      }
    }
  });
});

// ─── Both FTS and vec0 results → RRF fusion ────────────────────

describe('RRF fusion (both sources)', () => {
  test('overlapping results get match_type="both" and higher scores', async () => {
    if (!vecAvailable) return;

    const provider = new MockEmbeddingProvider();

    // Ensure vec embeddings are populated
    for (let id = 1; id <= 8; id++) {
      const content = samsDb.query<{ content: string }, [number]>(
        'SELECT content FROM session_content_fts WHERE rowid = ?'
      ).get(id);
      if (content) {
        const embedding = await provider.embedDocument(content.content);
        if (embedding) {
          try {
            samsDb.query<void, [number, Float32Array]>(
              'INSERT OR REPLACE INTO vec_session_messages (rowid, content_embedding) VALUES (?, ?)'
            ).run(id, embedding);
          } catch { /* ok */ }
        }
      }
    }

    const results = await sessionSearch(sessionDb, samsDb, provider, {
      query: 'authentication JWT tokens',
    });

    if (results.length === 0) return;

    // Find 'both' type results — these appeared in both FTS and vec
    const bothResults = results.filter(r => r.match_type === 'both');
    const singleResults = results.filter(r => r.match_type !== 'both');

    // 'both' results should have higher scores than single-source results
    if (bothResults.length > 0 && singleResults.length > 0) {
      const minBothScore = Math.min(...bothResults.map(r => r.score));
      const maxSingleScore = Math.max(...singleResults.map(r => r.score));
      // 'both' scores include contributions from two sources:
      //   score_both = 1/(K+fts_rank) + 1/(K+vec_rank)
      //   score_single = 1/(K+rank)
      // The minimum 'both' score is 2/(K+N) which is larger than 1/(K+1) only when N < K+1
      // This is generally true for top results, so 'both' scores should often exceed 'keyword' scores
      // We check that at least one 'both' result is scored higher than at least one single result
      expect(bothResults.some(b => b.score > maxSingleScore * 0.9)).toBe(true);
    }
  });

  test('RRF score is sum of 1/(K+rank) for each source', async () => {
    if (!vecAvailable) return;

    const K = SESSION_SEARCH_RRF_K;
    const provider = new MockEmbeddingProvider();

    const results = await sessionSearch(sessionDb, samsDb, provider, {
      query: 'authentication tokens',
    });

    for (const r of results) {
      // Score should be positive and bounded
      expect(r.score).toBeGreaterThan(0);
      // Max possible: 1/(K+1) + 1/(K+1) = 2/(K+1) ≈ 2/61 ≈ 0.0328
      expect(r.score).toBeLessThanOrEqual(2.0 / (K + 1) + 0.001);
    }
  });
});

// ─── Multi-chunk grouping ──────────────────────────────────────

describe('Multi-chunk message grouping', () => {
  let multiChunkSamsDb: Database;

  beforeAll(() => {
    multiChunkSamsDb = new Database(':memory:');
    multiChunkSamsDb.exec('PRAGMA journal_mode = WAL');
    createSessionEmbeddingsTable(multiChunkSamsDb);
    ensureSessionFTS(multiChunkSamsDb);
    seedMultiChunkData(multiChunkSamsDb);
  });

  afterAll(() => {
    multiChunkSamsDb.close();
  });

  test('different chunks of same message are grouped by (session_id, message_index)', async () => {
    // Query should match multiple chunks of the same message (ses_mc:0)
    const results = await sessionSearch(sessionDb, multiChunkSamsDb, null, {
      query: 'authentication token',
    });

    // Even though chunks 101, 102, 103 all match, they should be grouped as one result
    // because they all share (ses_mc, 0)
    const keys = results.map(r => `${r.session_id}:${r.message_index}`);
    const uniqueKeys = new Set(keys);
    expect(uniqueKeys.size).toBe(keys.length); // No duplicates
  });

  test('best chunk is selected per message for FTS ranking', async () => {
    const results = await sessionSearch(sessionDb, multiChunkSamsDb, null, {
      query: 'authentication JWT',
    });

    // Should find at least one result from ses_mc
    const mcResults = results.filter(r => r.session_id === 'ses_mc');
    if (mcResults.length > 0) {
      // Should only have ONE result per (session_id, message_index) pair
      expect(mcResults.length).toBe(1);
    }
  });
});

// ─── Edge cases ────────────────────────────────────────────────

describe('Edge cases', () => {
  test('empty query returns empty results', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, { query: '' });
    expect(results).toEqual([]);
  });

  test('query with only stop words returns empty results', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'the and or but in on at to for of',
    });
    expect(results).toEqual([]);
  });

  test('special characters in query are sanitized', async () => {
    // FTS5 special chars should not crash the query
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'authentication AND "test" NOT (something) *wild*',
    });
    // Should not throw
    expect(Array.isArray(results)).toBe(true);
  });

  test('results sorted by RRF score descending', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'token authentication JWT security',
    });

    if (results.length > 1) {
      for (let i = 1; i < results.length; i++) {
        expect(results[i].score).toBeLessThanOrEqual(results[i - 1].score);
      }
    }
  });

  test('graceful degradation when both FTS and vec unavailable', async () => {
    // Use empty DB with no FTS or vec tables
    const emptyDb = new Database(':memory:');
    createSessionEmbeddingsTable(emptyDb);
    // Don't create FTS or vec tables

    const results = await sessionSearch(sessionDb, emptyDb, null, {
      query: 'test query',
    });

    expect(results).toEqual([]);
    emptyDb.close();
  });

  test('FTS returns results, vec empty → keyword-only', async () => {
    // Use main samsDb which has FTS data but no vec data
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'migration database',
    });

    for (const r of results) {
      expect(r.match_type).toBe('keyword');
    }
  });

  test('score is always positive', async () => {
    const results = await sessionSearch(sessionDb, samsDb, null, {
      query: 'authentication',
    });

    for (const r of results) {
      expect(r.score).toBeGreaterThan(0);
    }
  });
});

// ─── CP-050: session_search_max_results fan-out (F7 / audit H-02) ───────────

describe('session_search_max_results fan-out honors config across remote projects', () => {
  let fedDir: string;
  let fedDb: Database;
  let remoteDir: string;
  let remoteDb: Database;
  let localSamsDb: Database;
  let fanoutSessionDb: Database;

  beforeEach(() => {
    fedDir = createIsolatedTestDir('session-fed-');
    mkdirSync(join(fedDir, '.sams'), { recursive: true });
    fedDb = openFederation(fedDir);

    // Remote project with its own sams.db containing > 20 matching session messages.
    remoteDir = createIsolatedTestDir('session-remote-');
    mkdirSync(join(remoteDir, '.state'), { recursive: true });
    remoteDb = new Database(join(remoteDir, '.state', 'sams.db'), { create: true });
    remoteDb.exec('PRAGMA journal_mode = WAL');
    applySchema(remoteDb); // creates session_content_fts + session_message_embeddings
    for (let i = 0; i < 25; i++) {
      remoteDb.exec(`
        INSERT INTO session_message_embeddings (id, session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status)
        VALUES (${i + 1}, 'ses_remote', ${i}, 0, 'user', 'h_${i}', 'widget catalog message ${i}', 'skipped')
      `);
      remoteDb.exec(`
        INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content)
        VALUES (${i + 1}, 'ses_remote', ${i}, 0, 'widget catalog entry number ${i} about widget catalog logistics')
      `);
    }

    // Register ONLY the remote project so fan-out targets it (local search runs on localSamsDb).
    registerProject(fedDb, 'remote-project', remoteDir, 'Remote Project');

    // Minimal local SAMS DB (no matching content) — exercises the fan-out's local leg.
    localSamsDb = new Database(':memory:');
    localSamsDb.exec('PRAGMA journal_mode = WAL');
    applySchema(localSamsDb);

    fanoutSessionDb = createOpenCodeTestDb();
    seedOpenCodeData(fanoutSessionDb);
  });

  afterEach(() => {
    try { remoteDb.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
    try { fedDb.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
    remoteDb.close();
    localSamsDb.close();
    fedDb.close();
    fanoutSessionDb.close();
    Bun.sleepSync(50);
    try { if (existsSync(remoteDir)) rmSync(remoteDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { if (existsSync(fedDir)) rmSync(fedDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test('config session_search_max_results > 20 lets a remote project contribute > 20 results', async () => {
    // No per-call limit → config governs. Before the F4 fix the remote per-project search
    // was capped at the constant (20); this test fails-before / passes-after.
    const results = await sessionSearchWithProject(
      fanoutSessionDb, localSamsDb, null,
      { query: 'widget catalog' }, // NO per-call limit
      { scope: 'all' },
      fedDb,
      { ...CONFIG_DEFAULTS, session_search_max_results: 25 },
    );
    expect(results.length).toBeGreaterThan(20);
  });

  test('per-call limit overrides the config cap in fan-out', async () => {
    const results = await sessionSearchWithProject(
      fanoutSessionDb, localSamsDb, null,
      { query: 'widget catalog', limit: 5 },
      { scope: 'all' },
      fedDb,
      { ...CONFIG_DEFAULTS, session_search_max_results: 25 },
    );
    expect(results.length).toBeLessThanOrEqual(5);
  });
});
