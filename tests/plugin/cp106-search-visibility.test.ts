/** G-WORD/G-QLAT at the existing native/MCP consumer boundaries; explicit synthetic inference only. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { runMigrations } from '../../src/core/migrations.js';
import { enterUnavailable, getEmbeddingAvailability, resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { fixture, seed, meta, vector } from '../fixtures/cp084.js';
import { createOpenCodeTestDb, seedOpenCodeData, certifyTestSessions, SESSION_IDS, PROJECT_PATHS } from '../session/session-test-helpers.js';
import { initialGenerations, writeGenerations } from '../../src/embedding/broker/failure-record.js';

const opened: Database[] = [];
beforeEach(() => resetEmbeddingHealthForTests());
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* preserve assertion */ } } });
const attribution = { binding: 'webgpu/fp16', modelArtifactManifest: '1'.repeat(64), tokenizerArtifactManifest: '2'.repeat(64) };
const context: any = { sessionID: 'cp106-visible', messageID: 'm', agent: 'test-agent', directory: PROJECT_PATHS.MAIN,
  worktree: PROJECT_PATHS.MAIN, abort: new AbortController().signal, metadata() {}, async ask() {} };
type Tool = 'sams_search' | 'file_search' | 'session_search';
function provider(detail: 'service_starting' | 'timeout' | 'healthy' = 'service_starting', root?: string): EmbeddingProvider {
  return { modelId: EMBEDDING_MODEL_ID, dimensions: 768, embeddingMode: 'gpu', ...(root ? { brokerRuntimeDirectory: root } : {}),
    async embedDocument() { return null; }, async embedQuery() { return detail === 'healthy' ? vector() : null; },
    async embedQueryAttributed() {
      if (detail === 'timeout') enterUnavailable('broker_unavailable', 7, 3);
      return detail === 'healthy' ? { vector: vector(), binding: 'webgpu/fp16', attribution }
        : { vector: null, binding: null, attribution: null, miss: detail };
    } };
}
function rig(value: EmbeddingProvider, large = false) {
  const { db } = fixture(); opened.push(db);
  expect(runMigrations(db).success).toBe(true);
  seed(db, 1, { content: large ? 'authentication '.repeat(3_000) : 'authentication is documented', estimated_tokens: large ? 10_000 : 6 });
  if (large) for (let n = 2; n <= 20; n++) seed(db, n, { content: 'authentication '.repeat(3_000), estimated_tokens: 10_000 });
  db.exec(`INSERT INTO project_file_manifest(id,file_path,file_hash,file_mtime,file_size) VALUES(1,'authentication.md','hash',0,20);
    INSERT INTO project_files(file_id,section_key,section_hash,chunk_index,chunk_content,embedding_status)
      VALUES(1,'authentication','chunk-hash',0,'authentication file text','pending');`);
  db.query(`INSERT INTO session_message_embeddings(id,session_id,message_index,role,content_hash,content_preview,embedding_status)
    VALUES(1,?,0,'user','hash','authentication question','pending')`).run(SESSION_IDS.S1);
  db.query(`INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content)
    VALUES(1,?,0,0,'authentication question')`).run(SESSION_IDS.S1);
  certifyTestSessions(db, [SESSION_IDS.S1]);
  const sessionDb = createOpenCodeTestDb(); opened.push(sessionDb); seedOpenCodeData(sessionDb);
  meta(db, 'last_maintenance_session_index', '25');
  const common = { db, readDb: db, sessionDb, embeddingProvider: value, federationDb: null, projectPath: PROJECT_PATHS.MAIN,
    resolvedConfig: { ...CONFIG_DEFAULTS, read_output_max_bytes: 16_384 } };
  const native = createOpenCodeTools({ ...common, sessionManager: new SessionManager() });
  const mcp = createMCPTools(common);
  return async (kind: 'native' | 'mcp', tool: Tool) => {
    const args = { query: 'authentication', ...(tool === 'sams_search' ? { max_results: large ? 20 : 3 } : {}) };
    const raw = kind === 'native' ? await native[tool]!.execute(args as never, context)
      : await mcp.find(definition => definition.name === tool)!.handler(args);
    return { payload: typeof raw === 'string' ? JSON.parse(raw) : raw as any,
      bytes: Buffer.byteLength(typeof raw === 'string' ? raw : JSON.stringify(raw)) };
  };
}

for (const kind of ['native', 'mcp'] as const) for (const tool of ['sams_search', 'file_search', 'session_search'] as const) {
  test(`G-WORD ${kind} ${tool} reports this call's slow-start miss and leaves the realm healthy`, async () => {
    const call = rig(provider());
    const { payload } = await call(kind, tool);
    expect(payload.meaning_skipped).toMatchObject({ reason: 'query_embedding_missed', detail: 'service_starting' });
    expect(payload.note).toContain('before concluding something is absent');
    expect(payload.note).toContain('query only');
    expect(payload).not.toHaveProperty('semantic_unavailable');
    expect(getEmbeddingAvailability().available).toBe(true);
    expect(payload.results.length).toBeGreaterThan(0);
  });
}
for (const kind of ['native', 'mcp'] as const) test(`G-WORD ${kind} an already-down GPU carries state but no clock or per-call miss`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'cp106-visible-gpu-')), now = Date.now();
  writeGenerations(root, { ...initialGenerations(), generationsOpened: 1, generationsClosed: 1 });
  writeFileSync(join(root, 'gpu-recovery'), JSON.stringify({ schema: 'sams.broker.gpu-recovery/1', consecutiveFailures: 1,
    incidentStartedAtMs: now - 10_000, lastFailureAtMs: now - 1_000, countedGeneration: 1,
    nextAttemptAtMs: now + 30_000, bootEpochMs: now - uptime() * 1_000 }), { mode: 0o600 });
  const call = rig(provider('service_starting', root)); enterUnavailable('broker_unavailable', 7, 3);
  for (const tool of ['sams_search', 'file_search', 'session_search'] as const) {
    const { payload } = await call(kind, tool);
    expect(payload.semantic_unavailable).toMatchObject({ reason: 'broker_unavailable', gpu: { state: 'recovering' } });
    expect(payload).not.toHaveProperty('meaning_skipped');
    expect(Object.keys(payload.semantic_unavailable.gpu)).toEqual(['state']);
    expect(payload.note).toContain('before concluding something is absent');
  }
});
for (const kind of ['native', 'mcp'] as const) test(`G-QLAT ${kind} a timeout after an available start reports both scopes`, async () => {
  const call = rig(provider('timeout'));
  const { payload } = await call(kind, 'sams_search');
  expect(payload.meaning_skipped).toMatchObject({ reason: 'query_embedding_missed', detail: 'timeout' });
  expect(payload.semantic_unavailable).toMatchObject({ reason: 'broker_unavailable' });
});
for (const kind of ['native', 'mcp'] as const) test(`G-WORD ${kind} healthy attributed inference omits all degradation fields`, async () => {
  const call = rig(provider('healthy'));
  for (const tool of ['sams_search', 'file_search', 'session_search'] as const) {
    const { payload } = await call(kind, tool);
    expect(payload).not.toHaveProperty('semantic_unavailable'); expect(payload).not.toHaveProperty('meaning_skipped');
    expect(payload.note ?? '').not.toContain('before concluding something is absent');
  }
});
for (const kind of ['native', 'mcp'] as const) test(`G-WORD ${kind} the composed miss note remains inside a near-budget page`, async () => {
  const call = rig(provider(), true), { payload, bytes } = await call(kind, 'sams_search');
  expect(bytes).toBeLessThanOrEqual(16_384);
  expect(payload.meaning_skipped).toMatchObject({ reason: 'query_embedding_missed' });
  expect(payload.note).toContain('before concluding something is absent');
  expect(payload.results.length).toBeGreaterThan(0);
});
