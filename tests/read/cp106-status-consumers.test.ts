/** Public status entrypoint exists on the control; no new production import is needed to discover these tests. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, uptime } from 'node:os';
import { getStatus } from '../../src/read/status.js';
import { runMigrations } from '../../src/core/migrations.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { fixture, meta, seed, vector } from '../fixtures/cp084.js';
import { initialGenerations, writeGenerations } from '../../src/embedding/broker/failure-record.js';

const opened: Database[] = [];
const attribution = { binding: 'webgpu/fp16', modelArtifactManifest: '1'.repeat(64), tokenizerArtifactManifest: '2'.repeat(64) };
const label = 'nomic-embed-text-v1.5/fp16/tp1';
const space = `${label}@${createHash('sha256').update(JSON.stringify([
  attribution.modelArtifactManifest, attribution.tokenizerArtifactManifest, 768, 'tp1',
])).digest('hex').slice(0, 16)}`;
beforeEach(() => resetEmbeddingHealthForTests());
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* preserve the assertion */ } } });

function fresh() {
  const { db } = fixture(); opened.push(db);
  expect(runMigrations(db).success).toBe(true);
  return db;
}
function provider(fields: Partial<EmbeddingProvider> = {}): EmbeddingProvider {
  return { modelId: EMBEDDING_MODEL_ID, dimensions: 768, embeddingMode: 'gpu', embeddingModeSource: 'default',
    async embedQuery() { throw new Error('Status must not establish the service'); },
    async embedDocument() { throw new Error('Status must not load a model'); }, ...fields };
}
async function report(db: Database, value: EmbeddingProvider | null = provider()) {
  const changes = db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n;
  const result = (await getStatus({ readDb: db, federationDb: null, projectPath: 'C:/cp106-status-owned', embeddingProvider: value }, {})).projects[0];
  expect(db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n).toBe(changes);
  if (!result || !('identity' in result)) throw new Error('Expected own project report');
  return result;
}
function seedSpace(db: Database) {
  // The base has no provenance feature. Let the existing status API run and fail its
  // output assertion, rather than throwing during test-module import or fixture setup.
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='vector_spaces'").get()) return;
  db.query(`INSERT OR IGNORE INTO vector_spaces
    (space_id,kind,label,model_id,weights_file,model_manifest,tokenizer_manifest,dimensions,text_preparation,recorded_at)
    VALUES (?,'produced',?,?,'model_fp16.onnx',?,?,768,'tp1',datetime('now'))`)
    .run(space, label, EMBEDDING_MODEL_ID, attribution.modelArtifactManifest, attribution.tokenizerArtifactManifest);
  expect(db.query('SELECT 1 FROM vector_spaces WHERE space_id=?').get(space)).not.toBeNull();
  db.query(`INSERT INTO vector_table_spaces(vec_table,space_id) VALUES ('vec_state_entries',?)
    ON CONFLICT(vec_table) DO UPDATE SET space_id=excluded.space_id`).run(space);
}
function produced(db: Database) {
  seedSpace(db); const id = seed(db, 1, { content: 'current short text', estimated_tokens: 4, embedding_status: 'complete' });
  const rowid = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id=?').get(id)!.id;
  db.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(rowid, vector());
  if (db.query("SELECT 1 FROM sqlite_master WHERE name='vector_provenance'").get()) db.query(`INSERT INTO vector_provenance
    (vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
    VALUES ('vec_state_entries',?,?,'webgpu/fp16','scalar',?,'produced')`).run(rowid, space,
    createHash('sha256').update('search_document: current short text').digest('hex'));
}

test('G-STATUS separates default policy, an idle service and an unobserved space without inference', async () => {
  const db = fresh(); seedSpace(db);
  const result = await report(db);
  expect(result.embedding_service).toMatchObject({ mode: 'gpu', mode_source: 'default', gpu: { state: 'not_started' } });
  expect(result.vector_provenance?.comparison_space).toBe('not_yet_observed');
  expect(JSON.stringify(result)).not.toContain('GPU embedding service recovering');
});
test('G-STATUS explicit global CPU-only mode is not applicable to GPU recovery', async () => {
  const result = await report(fresh(), provider({ embeddingMode: 'cpu_only', embeddingModeSource: 'global' }));
  expect(result.embedding_service).toMatchObject({ mode: 'cpu_only', mode_source: 'global', gpu: { state: 'not_applicable' } });
  expect(JSON.stringify(result)).not.toContain('reboot or driver');
});
test('G-STATUS an ignored project CPU key is visible without changing computer GPU mode', async () => {
  const anomaly = "This project's configuration sets CPU-only, but embedding mode is a computer setting and is read only from global configuration.";
  const result = await report(fresh(), provider({ embeddingModeAnomaly: anomaly }));
  expect(result.embedding_service).toMatchObject({ mode: 'gpu', mode_anomaly: anomaly });
  expect(result.anomalies).toContain(anomaly);
});
test('G-STATUS only actually observed attribution permits concrete eligibility; the declaration alone does not', async () => {
  const db = fresh(); produced(db);
  const cold = await report(db);
  expect(cold.vector_provenance?.comparison_space).toBe('not_yet_observed');
  const warm = await report(db, provider({ lastProducedAttribution: attribution }));
  expect(warm.embedding_service).toMatchObject({ gpu: { state: 'serving' } });
  expect((warm.vector_provenance?.tables as any)?.entries).toMatchObject({ stored_vectors: 1, produced_vectors: 1,
    eligible_vectors: 1, ineligible_vectors: 0, can_compare: true });
});
test('G-STATUS a retained physical vector without provenance is counted, withheld, and offers the explicit check command', async () => {
  const db = fresh(); produced(db);
  if (db.query("SELECT 1 FROM sqlite_master WHERE name='vector_provenance'").get()) db.exec('DELETE FROM vector_provenance');
  const value = await report(db, provider({ lastProducedAttribution: attribution }));
  expect((value.vector_provenance?.tables as any)?.entries).toMatchObject({ stored_vectors: 1, eligible_vectors: 0,
    ineligible_vectors: 1, complete_without_provenance: 1 });
  expect((value.vector_provenance?.audit as any)?.check).toContain('scripts');
  expect((value.vector_provenance?.audit as any)?.check).toContain('--check');
  expect((value.vector_provenance?.audit as any)?.repair).toContain('--repair');
});
test('G-STATUS current GPU mode conflict tells the operator to close other-mode windows, not kill a broker', async () => {
  const value = await report(fresh(), provider({ embeddingModeConflict: true }));
  expect(value.embedding_service).toMatchObject({ available: false, mode: 'gpu', mode_conflict: true });
  expect((value.embedding_service as any).setup_action).toContain('Close the windows');
  expect((value.embedding_service as any).setup_action).not.toContain('kill');
});
test('G-STATUS parked counts and job receipts are content-free; arbitrary metadata keys cannot leak', async () => {
  const db = fresh();
  meta(db, 'embedding_drains_parked', JSON.stringify({ entries: 1, files: 2, sessions: 3, job: 4, total: 10, payload: 'DO_NOT_EMIT_BODY' }));
  meta(db, 'vector_job_completed_at', JSON.stringify({ at: new Date().toISOString(), refreshed: 8, checkedCohorts: 2,
    retiredLegacy: 3, unreadableSampleRows: 1, input_sha256: 'DO_NOT_EMIT_INPUT_SHA' }));
  const value = await report(db);
  expect((value.vector_provenance?.tables as any)?.files?.parked).toBe(2);
  expect((value.vector_provenance?.job as any)?.completion).toMatchObject({ refreshed: 8, checkedCohorts: 2, retiredLegacy: 3, unreadableSampleRows: 1 });
  expect(JSON.stringify(value)).not.toMatch(/DO_NOT_EMIT_BODY|DO_NOT_EMIT_INPUT_SHA|input_sha256/);
});
test('G-STATUS pending-only completion never certifies source indexing or overwrites full-run evidence', async () => {
  const db = fresh();
  const full = { trigger: 'maintenance', steps: 'full', finished_at: new Date().toISOString(), outcome: 'error',
    drain: { ran: true, write_failed: true, claims_stranded: 2 } };
  meta(db, 'session_index_last_full_run', JSON.stringify(full));
  meta(db, 'session_index_last_run', JSON.stringify({ ...full, steps: 'pending_only', outcome: 'complete',
    drain: { ran: true, write_failed: false, claims_stranded: 0 } }));
  const value = await report(db);
  expect(value.session_index.last_run).toMatchObject({ steps: 'pending_only', observation: 'Pending-only drain; indexing health not established.' });
  expect(value.session_index.last_full_run).toMatchObject({ outcome: 'error', drain: { write_failed: true, claims_stranded: 2 } });
});
test('G-STATUS same-boot recovery history distinguishes recovering and needs-attention with a bounded diagnostic action', async () => {
  const db = fresh(), root = mkdtempSync(join(tmpdir(), 'cp106-status-record-'));
  const now = Date.now();
  writeGenerations(root, { ...initialGenerations(), generationsOpened: 4, generationsClosed: 4 });
  for (const failures of [1, 4]) {
    writeFileSync(join(root, 'gpu-recovery'), JSON.stringify({ schema: 'sams.broker.gpu-recovery/1', consecutiveFailures: failures,
      incidentStartedAtMs: now - 900_000, lastFailureAtMs: now - 1_000, countedGeneration: 4,
      nextAttemptAtMs: now + 30_000, bootEpochMs: now - uptime() * 1_000 }), { mode: 0o600 });
    const value = await report(db, provider({ brokerRuntimeDirectory: root }));
    expect((value.embedding_service as any)?.gpu?.state).toBe(failures === 1 ? 'recovering' : 'needs_attention');
    expect((value.embedding_service as any)?.gpu?.consecutive_failures).toBe(failures);
    expect((value.embedding_service as any)?.gpu?.last_failure_cause).toBe('not_retained');
    // A fresh window has not yet had a call that marks realm health unavailable.
    // Its needs-attention anomaly must still lead to an actual setup action.
    if (failures === 4) expect((value.embedding_service as any)?.setup_action).toContain('Lead agent:');
    else expect((value.embedding_service as any)?.setup_action).toBeUndefined();
  }
});
test('U3 M1: a recovered incident gives a fresh window no attention state, anomaly or setup action', async () => {
  const db = fresh(), root = mkdtempSync(join(tmpdir(), 'cp106-status-recovered-')), now = Date.now();
  writeFileSync(join(root, 'gpu-recovery'), JSON.stringify({ schema: 'sams.broker.gpu-recovery/1', consecutiveFailures: 4,
    incidentStartedAtMs: now - 900_000, lastFailureAtMs: now - 600_001, countedGeneration: 7,
    nextAttemptAtMs: now - 1, bootEpochMs: now - uptime() * 1_000 }), { mode: 0o600 });
  writeGenerations(root, { ...initialGenerations(), generationsOpened: 8, generationsClosed: 8 });
  const value = await report(db, provider({ brokerRuntimeDirectory: root }));
  expect((value.embedding_service as any)?.gpu?.state).toBe('not_started');
  expect((value.embedding_service as any)?.setup_action).toBeUndefined();
  expect(value.anomalies.join(' ')).not.toMatch(/GPU embedding service/);
});
