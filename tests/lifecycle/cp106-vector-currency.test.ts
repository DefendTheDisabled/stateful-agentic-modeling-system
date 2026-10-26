import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import * as schema from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { BLOB_FAMILY, createBlobFixture, enrollBlobFixture } from '../fixtures/cp106-blob-family.js';
import { vectorStatus } from '../../src/read/embedding-status.js';
import { runVectorAuditCli } from '../../scripts/vector-audit.js';

const spacePath = '../../src/embedding/vector-space.js', currencyPath = '../../src/lifecycle/vector-currency.js';
const registryPath = '../../src/embedding/vector-family.js';
const v: typeof import('../../src/embedding/vector-space.js') | null = await import(spacePath).catch(() => null);
const c: typeof import('../../src/lifecycle/vector-currency.js') | null = await import(currencyPath).catch(() => null);
const r: typeof import('../../src/embedding/vector-family.js') | null = await import(registryPath).catch(() => null);
const GPU = { binding: 'webgpu/fp16', modelArtifactManifest: 'currency-model', tokenizerArtifactManifest: 'currency-tokenizer' };
const CPU = { ...GPU, binding: 'cpu/q8' };
const UNKNOWN = 'legacy-unknown@legacy';
const unit = (cos = 1) => { const out = new Float32Array(768); out[0] = cos; out[1] = Math.sqrt(1 - cos * cos); return out; };
const opened: Database[] = [];
const noYield = async () => {};
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
function contract() {
  expect(v, 'vector-space feature contract; not an absent-import behavioral proof').not.toBeNull();
  expect(c, 'currency job/audit feature contract').not.toBeNull();
  expect(r, 'generic family feature contract').not.toBeNull();
  expect(typeof c?.runVectorCurrencyJob).toBe('function');
  return { v: v!, c: c!, r: r! };
}
function fixture(path = ':memory:') {
  contract(); const db = new Database(path); opened.push(db);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=OFF; PRAGMA trusted_schema=OFF');
  expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
  expect(loadExtensions(db).vecLoaded).toBe(true); schema.applyVecSchema(db);
  return db;
}
function close(db: Database) { opened.splice(opened.indexOf(db), 1); db.close(); }
class Provider implements EmbeddingProvider {
  readonly dimensions = 768; readonly modelId = 'nomic-ai/nomic-embed-text-v1.5';
  embeddingMode: 'gpu' | 'cpu_only' = 'gpu'; attribution = GPU;
  scalarCalls: string[] = []; batchCalls: string[][] = [];
  vector: Float32Array | null = unit();
  beforeReturn?: (kind: 'scalar' | 'batch', texts: string[]) => void | Promise<void>;
  async embedDocument(text: string) { return (await this.embedDocumentAttributed(text)).vector; }
  async embedQuery() { return this.vector; }
  async embedDocumentAttributed(text: string) {
    this.scalarCalls.push(text); const vector = this.vector;
    await this.beforeReturn?.('scalar', [text]);
    return { vector, binding: this.attribution.binding, attribution: this.attribution };
  }
  async embedDocumentBatch(texts: string[]) { return [...(await this.embedDocumentBatchAttributed(texts)).vectors]; }
  async embedDocumentBatchAttributed(texts: string[]) {
    this.batchCalls.push([...texts]); const vectors = texts.map(() => this.vector);
    await this.beforeReturn?.('batch', texts);
    return { vectors, bindings: texts.map(() => this.attribution.binding), attributions: texts.map(() => this.attribution) };
  }
}
function state(db: Database, text = 'state input', retired = false): number {
  return Number(db.query(`INSERT INTO state_entries(entry_id,type,content,actor_type,embedding_status,invalid_at)
    VALUES (?,'observation',?,'agent','complete',?)`).run(`currency:${crypto.randomUUID()}`, text, retired ? '2026-01-01T00:00:00Z' : null).lastInsertRowid);
}
function file(db: Database, text: string): number {
  db.exec("INSERT OR IGNORE INTO project_file_manifest(id,file_path,file_hash,file_mtime,file_size) VALUES(1,'currency.md','hash',0,4)");
  const index = db.query<{ n: number }, []>('SELECT count(*) AS n FROM project_files').get()!.n;
  return Number(db.query(`INSERT INTO project_files(file_id,section_key,section_hash,chunk_index,chunk_content,embedding_status)
    VALUES(1,?,'hash',?,?,'complete')`).run(`section-${index}`, index, text).lastInsertRowid);
}
function session(db: Database, text: string): number {
  const index = db.query<{ n: number }, []>('SELECT count(*) AS n FROM session_message_embeddings').get()!.n;
  const id = Number(db.query(`INSERT INTO session_message_embeddings(session_id,message_index,role,content_hash,embedding_status)
    VALUES('currency-session',?,'user','hash','complete')`).run(index).lastInsertRowid);
  db.query('INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES (?,\'currency-session\',?,0,?)').run(id, index, text);
  return id;
}
function legacy(db: Database, table: string, rowid: number, options: { physical?: boolean; cosine?: number; binding?: string | null; cohort?: string } = {}): number {
  const storage = r!.vectorFamily(table)!.storage;
  if (options.physical !== false) db.query(`INSERT INTO ${storage.table}(${storage.rowid},${storage.vector}) VALUES (?,?)`)
    .run(rowid, new Uint8Array(unit(options.cosine).buffer));
  return Number(db.query(`INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,execution_binding,basis)
    VALUES (?,?,?,?,'legacy')`).run(table, rowid, options.cohort ?? UNKNOWN, options.binding ?? null).lastInsertRowid);
}
function produced(db: Database, id: number, text: string, provider = new Provider()) {
  expect(v!.storeVector(db, { table: 'vec_state_entries', rowid: id, sourceText: text, vector: unit(),
    attribution: provider.attribution, path: 'scalar', replace: true, mode: provider.embeddingMode }).stored).toBe(true);
}
function row(db: Database, id: number) { return db.query<any, [number]>('SELECT content,embedding_status,invalid_at FROM state_entries WHERE id=?').get(id)!; }
function provenance(db: Database, table: string, id: number) { return db.query<any, [string, number]>('SELECT * FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(table, id); }
function verdict(db: Database, table = 'vec_project_files', cohort = UNKNOWN) {
  return db.query<any, [string, string]>('SELECT * FROM vector_legacy_verdicts WHERE vec_table=? AND legacy_space_id=?').get(table, cohort);
}

describe('CP106 conditional audit and synchronous-disposal boundaries', () => {
  test('U3R N1: auditor 250-row missing-text repro never admits the unsampled sentinel remainder', async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider();
    const ids = Array.from({ length: 250 }, (_, i) => { const id = session(db, `probe ${i}`); legacy(db, 'vec_session_messages', id); return id; });
    const saved = db.query<{ rowid: number; content: string }, []>('SELECT rowid,content FROM session_content_fts').all();
    db.exec('DELETE FROM session_content_fts');
    const result = await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    expect(verdict(db, 'vec_session_messages')?.verdict).toBe('refused');
    expect(JSON.parse(verdict(db, 'vec_session_messages').basis)).toMatchObject({ target: 200, drawn: 250, readable: 0, unreadable: 250, sampleSize: 0 });
    expect(provider.batchCalls).toHaveLength(0);
    expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vec_session_messages').get()!.n).toBe(250);
    for (const row of saved) db.query("INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES (?,'currency-session',0,0,?)").run(row.rowid, row.content);
    expect(v.getEligibleVectors(db, 'vec_session_messages', ids, v.spaceFromAttribution(GPU)).size).toBe(0);
    expect(result.refusedCohorts).toBe(1);
  });
  test('U3R N1: thrown source read is failed job work, never row deletion or a cohort verdict', async () => {
    const { c } = contract(); const db = fixture(), provider = new Provider();
    db.transaction(() => { for (let i = 0; i < 250; i++) legacy(db, 'vec_session_messages', session(db, `read error ${i}`)); })();
    const faulty = new Proxy(db, { get(target, key) {
      if (key === 'query') return (sql: string) => {
        if (sql.includes('session_content_fts')) throw new Error('injected systematic source read error');
        return target.query(sql);
      };
      const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const result = await c.runVectorCurrencyJob(faulty, provider, { yield: noYield });
    expect(result.failed).toBeGreaterThan(0); expect(result.done).toBe(false);
    expect(verdict(db, 'vec_session_messages')).toBeNull();
    expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vec_session_messages').get()!.n).toBe(250);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM vector_provenance WHERE vec_table='vec_session_messages'").get()!.n).toBe(250);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM session_message_embeddings WHERE embedding_status='complete'").get()!.n).toBe(250);
    expect(result).toMatchObject({ drawnSampleRows: 1, readableSampleRows: 0, unreadableSampleRows: 0, sampleReadErrors: 1 });
  });
  for (const readable of [0]) test(`U3R N1: known binding with ${readable}/3 readable rows is a visible veto-not-evaluable checkpoint, not admission or re-embedding`, async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider(), known = v.legacySpaceForBinding(GPU.binding)!;
    const ids = Array.from({ length: 3 }, (_, i) => { const id = session(db, `known ${i}`); legacy(db, 'vec_session_messages', id, { cohort: known.spaceId, binding: GPU.binding }); return id; });
    db.query("INSERT INTO vector_legacy_provisional(vec_table,legacy_space_id,label,basis,decided_at) VALUES('vec_session_messages',?,?,'fixture',datetime('now'))").run(known.spaceId, known.label);
    const space = v.spaceFromAttribution(GPU)!;
    expect(v.getEligibleVectors(db, 'vec_session_messages', ids, space).size).toBe(3);
    for (const id of ids.slice(readable)) db.query('DELETE FROM session_content_fts WHERE rowid=?').run(id);
    const before = JSON.stringify(['vector_provenance', 'vec_session_messages', 'session_message_embeddings'].map(table => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()));
    const result = await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    expect(verdict(db, 'vec_session_messages', known.spaceId)).toBeNull();
    expect(result).toMatchObject({ done: false, remainingCohorts: 1, checkpoints: [{ reason: 'veto_not_evaluable', target: 3, drawn: 3, readable, unreadable: 3 - readable }] });
    expect(JSON.stringify(['vector_provenance', 'vec_session_messages', 'session_message_embeddings'].map(table => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()))).toBe(before);
    expect(v.getEligibleVectors(db, 'vec_session_messages', ids, space).size).toBe(0);
    expect((vectorStatus(db, null, new Map(), ':memory:', []) as any).job.checkpoints).toMatchObject([{ reason: 'veto_not_evaluable', readable }]);
    expect(provider.batchCalls).toHaveLength(0);
  });
  for (const knownBinding of [false, true]) for (const [poolSize, unreadable] of [[150, 1], [30, 3]]) test(`U3F1: normal exhausted pool ${poolSize}/${unreadable} missing, including auditor 150-row repro (known=${knownBinding})`, async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider();
    const cohort = knownBinding ? v.legacySpaceForBinding(GPU.binding)!.spaceId : UNKNOWN;
    const ids = Array.from({ length: poolSize }, (_, i) => {
      const id = session(db, `F1 readable ${i}`); legacy(db, 'vec_session_messages', id, { cohort }); return id;
    });
    for (const id of ids.slice(0, unreadable)) db.query('DELETE FROM session_content_fts WHERE rowid=?').run(id);
    const result = await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    const receipt = verdict(db, 'vec_session_messages', cohort);
    expect(receipt?.verdict).toBe('admitted');
    expect(JSON.parse(receipt.basis)).toMatchObject({ poolSize, target: poolSize, drawn: poolSize, readable: poolSize - unreadable, unreadable, sampleSize: poolSize - unreadable });
    expect(provider.batchCalls.flat()).toHaveLength(poolSize - unreadable);
    expect(result).toMatchObject({ done: true, failed: 0, checkpoints: [] });
    expect(provenance(db, 'vec_session_messages', ids[0])).toBeNull();
    expect(v.getEligibleVectors(db, 'vec_session_messages', ids, v.spaceFromAttribution(GPU)).size).toBe(poolSize - unreadable);
    expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vec_session_messages').get()!.n).toBe(poolSize - unreadable);
  });
  for (const readable of [1, 2]) test(`U3F1: the two-row allowance admits ${readable}/3 readable, including the former deliberate 2/3 checkpoint`, async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider(), cohort = v.legacySpaceForBinding(GPU.binding)!.spaceId;
    const ids = Array.from({ length: 3 }, (_, i) => { const id = session(db, `tiny ${i}`); legacy(db, 'vec_session_messages', id, { cohort }); return id; });
    for (const id of ids.slice(readable)) db.query('DELETE FROM session_content_fts WHERE rowid=?').run(id);
    expect((await c.runVectorCurrencyJob(db, provider, { yield: noYield })).done).toBe(true);
    expect(verdict(db, 'vec_session_messages', cohort)?.verdict).toBe('admitted');
    expect(provider.batchCalls.flat()).toHaveLength(readable);
  });
  for (const knownBinding of [false, true]) for (const [poolSize, unreadable] of [[10, 3], [10, 10], [2, 2]]) test(`U3F1: systematic missing-text fault retains all rows (known=${knownBinding}, unreadable=${unreadable}/${poolSize})`, async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider();
    const cohort = knownBinding ? v.legacySpaceForBinding(GPU.binding)!.spaceId : UNKNOWN;
    const ids = Array.from({ length: poolSize }, (_, i) => { const id = session(db, `systematic ${i}`); legacy(db, 'vec_session_messages', id, { cohort }); return id; });
    for (const id of ids.slice(0, unreadable)) db.query('DELETE FROM session_content_fts WHERE rowid=?').run(id);
    const result = await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    expect(verdict(db, 'vec_session_messages', cohort)?.verdict ?? null).toBe(knownBinding ? null : 'refused');
    expect(result.checkpoints).toHaveLength(knownBinding ? 1 : 0);
    expect(provider.batchCalls).toHaveLength(0);
    expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vec_session_messages').get()!.n).toBe(poolSize);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM vector_provenance WHERE vec_table='vec_session_messages'").get()!.n).toBe(poolSize);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM session_message_embeddings WHERE embedding_status='pending'").get()!.n).toBe(0);
  });
  test('U3F1: unchanged checkpoint membership parks sampling and the GPU probe, even beside an admitted cohort', async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider(), cohort = v.legacySpaceForBinding(GPU.binding)!.spaceId;
    legacy(db, 'vec_project_files', file(db, 'already admitted'), { cohort });
    for (let i = 0; i < 10; i++) legacy(db, 'vec_session_messages', session(db, `park ${i}`), { cohort });
    db.exec('DELETE FROM session_content_fts WHERE rowid<=3');
    expect((await c.runVectorCurrencyJob(db, provider, { yield: noYield })).checkpoints).toHaveLength(1);
    expect(verdict(db, 'vec_project_files', cohort)?.verdict).toBe('admitted');
    // New PIDs alone are not new membership: fingerprint the row IDs, not PIDs/counts.
    const sameId = db.query<{ vec_rowid: number }, []>("SELECT vec_rowid FROM vector_provenance WHERE vec_table='vec_session_messages' ORDER BY vec_rowid LIMIT 1").get()!.vec_rowid;
    db.query("DELETE FROM vector_provenance WHERE vec_table='vec_session_messages' AND vec_rowid=?").run(sameId);
    legacy(db, 'vec_session_messages', sameId, { cohort, physical: false });
    const calls = [provider.scalarCalls.length, provider.batchCalls.length];
    const result = await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    expect(result).toMatchObject({ done: false, drawnSampleRows: 0, remainingCohorts: 1 });
    expect(result.checkpoints).toHaveLength(1);
    expect([provider.scalarCalls.length, provider.batchCalls.length]).toEqual(calls);
    expect(c.vectorCurrencyJobWork(db).eligible).toBe(0);
    const anomalies: string[] = [], status = vectorStatus(db, null, new Map(), ':memory:', anomalies) as any;
    expect(anomalies.join('\n')).toContain('investigate the missing source text, then re-run the audit');
    expect(status.audit.repair).toContain('--repair');
    expect(status.job.counts_space).toBe('last_checked_job');
  });
  test('U3K3: the cohort-loop guard draws zero parked session rows beside undecided file work', async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider(), cohort = v.legacySpaceForBinding(GPU.binding)!.spaceId;
    for (let i = 0; i < 10; i++) legacy(db, 'vec_session_messages', session(db, `parked loop ${i}`), { cohort });
    db.exec('DELETE FROM session_content_fts WHERE rowid<=3');
    expect((await c.runVectorCurrencyJob(db, provider, { yield: noYield })).checkpoints).toHaveLength(1);
    for (let i = 0; i < 5; i++) legacy(db, 'vec_project_files', file(db, `undecided file ${i}`), { cohort });
    expect(c.vectorCurrencyJobWork(db).eligible).toBe(1); // The work-count filter cannot stop this call.
    const result = await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    const files = verdict(db, 'vec_project_files', cohort);
    expect(files?.verdict).toBe('admitted');
    const fileDraws = JSON.parse(files.basis).drawn;
    expect(fileDraws).toBe(5);
    // All other work in this call is the parked session cohort. Protect the loop
    // guard itself, independently of the earlier work-count checkpoint filter.
    expect(result.drawnSampleRows - fileDraws).toBe(0);
    expect(result).toMatchObject({ done: false, failed: 0, drawnSampleRows: 5, readableSampleRows: 5, unreadableSampleRows: 0 });
    expect(result.checkpoints).toHaveLength(1);
    expect(verdict(db, 'vec_session_messages', cohort)).toBeNull();
  });
  for (const knownBinding of [false, true]) for (const [label, allowedMissing, excessiveMissing] of [
    ['low/high share', 10, 80], ['integer boundary', 22, 23],
  ] as const) test(`U3K5: drawn-share ${label} admits only the sufficient sample (known=${knownBinding})`, async () => {
    const { c, v } = contract(), poolSize = 1000;
    // At 200 readable rows, the last passing integer is 22/222 missing; 23/223
    // fails. Exact 10% is not representable with 200 readable integer rows.
    for (const missing of [allowedMissing, excessiveMissing]) {
      const db = fixture(), provider = new Provider(), admitted = missing === allowedMissing;
      const cohort = knownBinding ? v.legacySpaceForBinding(GPU.binding)!.spaceId : UNKNOWN;
      const ids: number[] = [];
      db.transaction(() => {
        for (let i = 0; i < poolSize; i++) {
          const id = session(db, `large pool ${i}`); ids.push(id);
          legacy(db, 'vec_session_messages', id, { cohort });
        }
        // Every missing row is among the oldest 100. Random draws and replacements
        // are therefore all readable: observed counts need no RNG mock or seed.
        for (const id of ids.slice(0, missing)) db.query('DELETE FROM session_content_fts WHERE rowid=?').run(id);
      })();
      const result = await c.runVectorCurrencyJob(db, provider, { yield: noYield });
      const receipt = verdict(db, 'vec_session_messages', cohort);
      expect(receipt?.verdict ?? null).toBe(admitted ? 'admitted' : knownBinding ? null : 'refused');
      const counts = admitted || !knownBinding ? JSON.parse(receipt.basis) : result.checkpoints[0];
      expect(counts).toMatchObject({ poolSize, target: 200, drawn: 200 + missing, readable: 200, unreadable: missing });
      expect(result).toMatchObject({ failed: 0, sampleReadErrors: 0, drawnSampleRows: 200 + missing, readableSampleRows: 200, unreadableSampleRows: missing });
      expect(result.checkpoints).toHaveLength(!admitted && knownBinding ? 1 : 0);
      expect(provider.batchCalls.flat()).toHaveLength(admitted ? 200 : 0);
      expect(v.getEligibleVectors(db, 'vec_session_messages', ids, v.spaceFromAttribution(GPU)).size).toBe(admitted ? poolSize - missing : 0);
      expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vec_session_messages').get()!.n).toBe(admitted ? poolSize - missing : poolSize);
      expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM session_message_embeddings WHERE embedding_status='pending'").get()!.n).toBe(admitted ? missing : 0);
      close(db);
    }
  });
  test('U3F1: changed row-ID membership retries despite unchanged cohort size and maximum row ID', async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider(), cohort = v.legacySpaceForBinding(GPU.binding)!.spaceId;
    const ids = Array.from({ length: 11 }, (_, i) => session(db, `membership ${i}`));
    for (const id of ids) if (id !== ids[2]) legacy(db, 'vec_session_messages', id, { cohort });
    const saved = db.query<{ rowid: number; content: string }, []>('SELECT rowid,content FROM session_content_fts').all();
    db.exec('DELETE FROM session_content_fts');
    await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    const key = `${c.VECTOR_JOB_CHECKPOINT_PREFIX}vec_session_messages:${cohort}`;
    const before = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(key)!.value;
    expect(c.vectorCurrencyJobWork(db).eligible).toBe(0);
    db.query("DELETE FROM vector_provenance WHERE vec_table='vec_session_messages' AND vec_rowid=?").run(ids[1]);
    legacy(db, 'vec_session_messages', ids[2], { cohort });
    const changedWork = c.vectorCurrencyJobWork(db).eligible;
    for (const row of saved) db.query("INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES (?,'currency-session',0,0,?)").run(row.rowid, row.content);
    const result = await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    expect(result.done).toBe(true); expect(provider.scalarCalls).toHaveLength(2);
    expect(changedWork).toBe(1);
    expect(verdict(db, 'vec_session_messages', cohort)?.verdict).toBe('admitted');
    expect(JSON.parse(before).membershipFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(db.query('SELECT 1 FROM project_meta WHERE key=?').get(key)).toBeNull();
  });
  test('U3F1 K1: an emptied legacy cohort drops its checkpoint without another probe', async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider(), cohort = v.legacySpaceForBinding(GPU.binding)!.spaceId;
    for (let i = 0; i < 3; i++) legacy(db, 'vec_session_messages', session(db, `empty ${i}`), { cohort });
    db.exec('DELETE FROM session_content_fts');
    await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    const key = `${c.VECTOR_JOB_CHECKPOINT_PREFIX}vec_session_messages:${cohort}`;
    expect(db.query('SELECT 1 FROM project_meta WHERE key=?').get(key)).not.toBeNull();
    db.exec("DELETE FROM vector_provenance WHERE vec_table='vec_session_messages'");
    const result = await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    expect(result.done).toBe(true); expect(provider.scalarCalls).toHaveLength(1);
    expect(db.query('SELECT 1 FROM project_meta WHERE key=?').get(key)).toBeNull();
    expect(result.checkpoints).toEqual([]);
    expect((vectorStatus(db, null, new Map(), ':memory:', []) as any).job.checkpoints).toEqual([]);
  });
  test('U3F1: a physical vector appearing after the empty draw is not admitted without a comparison', async () => {
    const { c } = contract(); const db = fixture(), provider = new Provider(), id = session(db, 'late physical vector');
    legacy(db, 'vec_session_messages', id, { physical: false });
    let introduced = false;
    const racing = new Proxy(db, { get(target, key) {
      if (key === 'query') return (sql: string) => {
        const statement = target.query(sql);
        if (!sql.includes('ORDER BY random() LIMIT 100')) return statement;
        return new Proxy(statement, { get(stmt, method) {
          if (method === 'all') return (...args: any[]) => {
            const rows = Reflect.apply(stmt.all, stmt, args);
            if (!introduced) {
              introduced = true; const storage = r!.vectorFamily('vec_session_messages')!.storage;
              db.query(`INSERT INTO ${storage.table}(${storage.rowid},${storage.vector}) VALUES (?,?)`).run(id, new Uint8Array(unit(0.98).buffer));
            }
            return rows;
          };
          const value = Reflect.get(stmt, method, stmt); return typeof value === 'function' ? value.bind(stmt) : value;
        } });
      };
      const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const result = await c.runVectorCurrencyJob(racing, provider, { yield: noYield });
    expect(introduced).toBe(true); expect(verdict(db, 'vec_session_messages')).toBeNull();
    expect(result).toMatchObject({ done: false, skipped: 1 });
    expect(provider.batchCalls).toHaveLength(0);
    await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    expect(verdict(db, 'vec_session_messages')?.verdict).toBe('refused');
    expect(provider.batchCalls.flat()).toHaveLength(1);
  });
  test('U3F1: explicit CLI repair re-arms a checkpoint without embedding; check leaves it parked', async () => {
    const { c, v } = contract(); const root = mkdtempSync(join(tmpdir(), 'cp106-f1-cli-')), path = join(root, 'sams.db');
    const db = fixture(path), provider = new Provider(), cohort = v.legacySpaceForBinding(GPU.binding)!.spaceId;
    for (let i = 0; i < 3; i++) legacy(db, 'vec_session_messages', session(db, `CLI retry ${i}`), { cohort });
    db.exec('DELETE FROM session_content_fts');
    await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    const key = `${c.VECTOR_JOB_CHECKPOINT_PREFIX}vec_session_messages:${cohort}`, output: string[] = [];
    const log = spyOn(console, 'log').mockImplementation(value => { output.push(String(value)); });
    try {
      expect(await runVectorAuditCli(['--db', path, '--check', '--table', 'vec_session_messages'])).toBe(0);
      expect(db.query('SELECT 1 FROM project_meta WHERE key=?').get(key)).not.toBeNull();
      expect(await runVectorAuditCli(['--db', path, '--repair', '--table', 'vec_project_files'])).toBe(0);
      expect(db.query('SELECT 1 FROM project_meta WHERE key=?').get(key)).not.toBeNull();
      expect(await runVectorAuditCli(['--db', path, '--repair', '--table', 'vec_session_messages'])).toBe(0);
    } finally { log.mockRestore(); }
    expect(JSON.parse(output[1]).legacy_checks_rearmed).toBe(0);
    expect(JSON.parse(output[2]).legacy_checks_rearmed).toBe(1);
    expect(db.query('SELECT 1 FROM project_meta WHERE key=?').get(key)).toBeNull();
    expect(provider.scalarCalls).toHaveLength(1); // The CLI itself never calls the provider.
    expect((await c.runVectorCurrencyJob(db, provider, { yield: noYield })).drawnSampleRows).toBe(3);
    expect(provider.scalarCalls).toHaveLength(2);
  });
  test('U3R N1: one confirmed-missing row draws a replacement and still yields a full valid sample', async () => {
    const { c } = contract(); const db = fixture(), provider = new Provider();
    const ids = Array.from({ length: 201 }, (_, i) => { const id = session(db, `replacement ${i}`); legacy(db, 'vec_session_messages', id); return id; });
    db.query('DELETE FROM session_content_fts WHERE rowid=?').run(ids[0]);
    const result = await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    const receipt = verdict(db, 'vec_session_messages');
    expect(receipt.verdict).toBe('admitted');
    expect(JSON.parse(receipt.basis)).toMatchObject({ target: 200, drawn: 201, readable: 200, unreadable: 1, sampleSize: 200 });
    expect(result).toMatchObject({ done: true, failed: 0, drawnSampleRows: 201, readableSampleRows: 200, unreadableSampleRows: 1 });
    expect(provider.batchCalls.flat()).toHaveLength(200);
    expect(provenance(db, 'vec_session_messages', ids[0])).toBeNull();
    expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vec_session_messages').get()!.n).toBe(200);
  });
  test('U3R N1: a late thrown source read fails the job without publishing a verdict', async () => {
    const { c } = contract(); const db = fixture(), provider = new Provider(); let fail = false;
    legacy(db, 'vec_session_messages', session(db, 'late read fault'));
    const faulty = new Proxy(db, { get(target, key) {
      if (key === 'query') return (sql: string) => { if (fail && sql.includes('session_content_fts')) throw new Error('late source read'); return target.query(sql); };
      const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const result = await c.runVectorCurrencyJob(faulty, provider, { yield: noYield, beforeVerdictCommit: async () => { fail = true; } });
    expect(result.failed).toBeGreaterThan(0); expect(result.done).toBe(false);
    expect(verdict(db, 'vec_session_messages')).toBeNull(); expect(provenance(db, 'vec_session_messages', 1)).not.toBeNull();
    expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vec_session_messages').get()!.n).toBe(1);
  });
  test('U3R N1: missing text restored before isolation is not deleted', async () => {
    const { c } = contract(); const db = fixture(), provider = new Provider(); let restored = false;
    const ids = Array.from({ length: 201 }, (_, i) => { const id = session(db, `restored ${i}`); legacy(db, 'vec_session_messages', id); return id; });
    db.query('DELETE FROM session_content_fts WHERE rowid=?').run(ids[0]);
    const result = await c.runVectorCurrencyJob(db, provider, { yield: async () => {
      if (!restored) { restored = true; db.query("INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES (?,'currency-session',0,0,'restored 0')").run(ids[0]); }
    } });
    expect(result.done).toBe(true); expect(verdict(db, 'vec_session_messages').verdict).toBe('admitted');
    expect(provenance(db, 'vec_session_messages', ids[0])).not.toBeNull();
    expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vec_session_messages').get()!.n).toBe(201);
  });
  test('U3R N1: a concurrent completed check wins over a stale incomplete draw', async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider(), known = v.legacySpaceForBinding(GPU.binding)!;
    const ids = Array.from({ length: 3 }, (_, i) => { const id = session(db, `concurrent ${i}`); legacy(db, 'vec_session_messages', id, { cohort: known.spaceId, binding: GPU.binding }); return id; });
    db.query('DELETE FROM session_content_fts WHERE rowid=?').run(ids[0]); let resumed = false;
    const result = await c.runVectorCurrencyJob(db, provider, { batchSize: 1, yield: async () => {
      if (resumed) return; resumed = true;
      db.query("INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES (?,'currency-session',0,0,'concurrent 0')").run(ids[0]);
      expect((await c.runVectorCurrencyJob(db, new Provider(), { yield: noYield })).done).toBe(true);
    } });
    expect(result.checkpoints).toEqual([]); expect(verdict(db, 'vec_session_messages', known.spaceId).verdict).toBe('admitted');
    expect((vectorStatus(db, null, new Map(), ':memory:', []) as any).job.checkpoints).toEqual([]);
  });
  test('U3R N1: replacement cursor abort+close records draws but performs no late SQL', async () => {
    const { c } = contract(); const db = fixture(), provider = new Provider(), abort = new AbortController(); let yields = 0, closed = false, late = 0;
    for (let i = 0; i < 250; i++) legacy(db, 'vec_session_messages', session(db, `dispose ${i}`));
    db.exec('DELETE FROM session_content_fts');
    const guarded = new Proxy(db, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return (...args: any[]) => { if (closed && ['query', 'prepare', 'exec'].includes(String(key))) { late++; throw new Error('late SQL'); } return value.apply(target, args); };
    } });
    const result = await c.runVectorCurrencyJob(guarded, provider, { signal: abort.signal, batchSize: 1, yield: async () => {
      if (++yields === 201) { abort.abort(); close(db); closed = true; }
    } });
    expect(result.interrupted).toBe(true); expect(result.drawnSampleRows).toBe(201); expect(late).toBe(0);
  });
  test('U3 S2: unreadable sentinel cohort is logically isolated; later cohort and completion audit continue', async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider();
    const bad = session(db, 'missing FTS'), good = session(db, 'healthy cohort');
    legacy(db, 'vec_session_messages', bad);
    const known = v.legacySpaceForBinding(GPU.binding)!;
    legacy(db, 'vec_session_messages', good, { cohort: known.spaceId, binding: GPU.binding });
    db.query('DELETE FROM session_content_fts WHERE rowid=?').run(bad);
    const stale = state(db, 'stale produced'); produced(db, stale, 'stale produced');
    db.query("UPDATE vector_provenance SET input_sha256='not-current' WHERE vec_table='vec_state_entries'").run();
    const result = await c.runVectorCurrencyJob(db, provider, { yield: noYield });
    expect(result).toMatchObject({ done: true, unreadableSampleRows: 1, failed: 0 });
    expect(verdict(db, 'vec_session_messages', known.spaceId)?.verdict).toBe('admitted');
    expect(row(db, stale).embedding_status).toBe('pending');
    expect(verdict(db, 'vec_session_messages')?.verdict).toBe('refused');
    expect(provenance(db, 'vec_session_messages', bad)).not.toBeNull();
    expect(v.getEligibleVectors(db, 'vec_session_messages', [bad], v.spaceFromAttribution(GPU)).size).toBe(0);
    expect(JSON.parse(db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='vector_job_completed_at'").get()!.value).unreadableSampleRows).toBe(1);
    expect(provider.batchCalls.flat()).toContain('healthy cohort');
  });
  test('U3 S3: same-binding receipt distinguishes recorded and inferred rows', async () => {
    const { c, v } = contract(); const db = fixture(), provider = new Provider(), known = v.legacySpaceForBinding(GPU.binding)!;
    legacy(db, 'vec_project_files', file(db, 'recorded'), { cohort: known.spaceId, binding: GPU.binding });
    legacy(db, 'vec_project_files', file(db, 'inferred'), { cohort: known.spaceId });
    expect((await c.runVectorCurrencyJob(db, provider, { yield: noYield })).done).toBe(true);
    expect(JSON.parse(verdict(db, 'vec_project_files', known.spaceId).basis)).toMatchObject({ basis: 'binding', recordedBindingRows: 1, inferredBindingRows: 1 });
  });
  test('stale produced and complete-without-provenance quarantine, while current control and primary text survive', async () => {
    const { c } = contract(); const db = fixture(), stale = state(db, 'stale input'), missing = state(db, 'missing'), good = state(db, 'good');
    for (const [id, text] of [[stale, 'stale input'], [missing, 'missing'], [good, 'good']] as const) produced(db, id, text);
    db.query('UPDATE vector_provenance SET input_sha256=? WHERE vec_rowid=?').run(v!.inputFingerprint('different input'), stale);
    db.query('DELETE FROM vector_provenance WHERE vec_rowid=?').run(missing);
    db.query("INSERT INTO project_meta(key,value) VALUES ('vector_checking:vec_state_entries','true')").run();
    expect(await c.auditVectorCurrency(db, 'vec_state_entries', { yield: noYield })).toEqual({ assessed: 2, findings: 1, quarantined: 1, missingProvenance: 1, queuedMissingProvenance: 1, interrupted: false });
    expect(row(db, stale)).toMatchObject({ content: 'stale input', embedding_status: 'pending' });
    expect(row(db, missing).embedding_status).toBe('pending'); expect(row(db, good).embedding_status).toBe('complete');
    expect(db.query('SELECT rowid FROM vec_state_entries').all()).toEqual([{ rowid: good }]);
    expect(db.query("SELECT value FROM project_meta WHERE key='vector_checking:vec_state_entries'").get()).toBeNull();
  });

  test('repair:false reports observed findings separately and performs no writes/transaction/flag clear', async () => {
    const { c } = contract(); const db = fixture(), stale = state(db, 'stale'), missing = state(db, 'missing');
    produced(db, stale, 'stale'); produced(db, missing, 'missing');
    db.query('UPDATE vector_provenance SET input_sha256=? WHERE vec_rowid=?').run(v!.inputFingerprint('wrong'), stale);
    db.query('DELETE FROM vector_provenance WHERE vec_rowid=?').run(missing);
    db.exec("INSERT INTO project_meta(key,value) VALUES('vector_checking:vec_state_entries','true')");
    const before = db.query<any, []>('SELECT total_changes() AS n').get().n;
    const readOnly = new Proxy(db, { get(target, key) {
      if (key === 'exec') return () => { throw new Error('readonly-audit write/transaction guard'); };
      const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const result = await c.auditVectorCurrency(readOnly, 'vec_state_entries', { repair: false, yield: noYield });
    expect(result).toEqual({ assessed: 1, findings: 1, quarantined: 0, missingProvenance: 1, queuedMissingProvenance: 0, interrupted: false });
    expect(db.query<any, []>('SELECT total_changes() AS n').get().n).toBe(before);
    expect(row(db, stale).embedding_status).toBe('complete'); expect(row(db, missing).embedding_status).toBe('complete');
    expect(db.query<any, []>("SELECT value FROM project_meta WHERE key='vector_checking:vec_state_entries'").get().value).toBe('true');
    // Confusable positive: this same instrument must detect the repair transaction.
    await expect(c.auditVectorCurrency(readOnly, 'vec_state_entries', { yield: noYield })).rejects.toThrow('readonly-audit write/transaction guard');
    expect((await c.auditVectorCurrency(db, 'vec_state_entries', { yield: noYield })).quarantined).toBe(1);
  });

  for (const leaveStale of [false, true]) test(`highest-PID A→B→A re-production is never an assessed-record update (leave newer stale=${leaveStale})`, async () => {
    const { c } = contract(); const db = fixture(), id = state(db, 'A'); produced(db, id, 'A');
    const oldPid = provenance(db, 'vec_state_entries', id).pid;
    db.exec('DROP TRIGGER vp_state_content'); db.query('UPDATE state_entries SET content=? WHERE id=?').run('B', id);
    const result = await c.auditVectorCurrency(db, 'vec_state_entries', { yield: noYield, beforeConditionalWrite: async () => {
      produced(db, id, 'B'); db.query('UPDATE state_entries SET content=? WHERE id=?').run('A', id); produced(db, id, 'A');
      if (leaveStale) db.query('UPDATE state_entries SET content=? WHERE id=?').run('B', id);
    } });
    expect(result.quarantined).toBe(0); expect(provenance(db, 'vec_state_entries', id).pid).toBeGreaterThan(oldPid);
    expect(row(db, id).embedding_status).toBe('complete'); expect(db.query('SELECT rowid FROM vec_state_entries').all()).toEqual([{ rowid: id }]);
    schema.installProvenanceTriggers(db);
  });

  test('generic BLOB audit uses owner quarantine and independently computed slice, not a fabricated source status', async () => {
    const { c, r, v } = contract(); const db = fixture(); enrollBlobFixture(r); createBlobFixture(db); schema.installProvenanceTriggers(db);
    expect(v.storeVector(db, { table: BLOB_FAMILY, rowid: 1, sourceText: v.vectorSourceRow(db, BLOB_FAMILY, 1)!.text,
      attribution: GPU, vector: unit(), path: 'batch' }).stored).toBe(true);
    db.exec("UPDATE fixture_vector_sets SET state='embedded'");
    db.exec('DROP TRIGGER vp_fixture_source'); db.exec("UPDATE fixture_vector_sources SET content='A😀changed slice input'");
    expect((await c.auditVectorCurrency(db, BLOB_FAMILY, { yield: noYield })).quarantined).toBe(1);
    expect(db.query<any, []>('SELECT state FROM fixture_vector_sets').get().state).toBe('retry');
    expect(db.query('SELECT * FROM fixture_blob_vectors').all()).toEqual([]);
  });

  test('checking is cleared only after uninterrupted audit with definitions restored', async () => {
    const { c } = contract(); const db = fixture(), id = state(db, 'current'); produced(db, id, 'current');
    db.exec("INSERT INTO project_meta(key,value) VALUES('vector_checking:vec_state_entries','true'); DROP TRIGGER vp_state_content");
    await c.auditVectorCurrency(db, 'vec_state_entries', { yield: noYield });
    expect(db.query<any, []>("SELECT value FROM project_meta WHERE key='vector_checking:vec_state_entries'").get().value).toBe('true');
    schema.installProvenanceTriggers(db); const signal = new AbortController();
    const interrupted = await c.auditVectorCurrency(db, 'vec_state_entries', { signal: signal.signal, yield: async () => { signal.abort(); } });
    expect(interrupted.interrupted).toBe(true);
    expect(db.query<any, []>("SELECT value FROM project_meta WHERE key='vector_checking:vec_state_entries'").get().value).toBe('true');
    await c.auditVectorCurrency(db, 'vec_state_entries', { yield: noYield });
    expect(db.query("SELECT 1 FROM project_meta WHERE key='vector_checking:vec_state_entries'").get()).toBeNull();
  });

  for (const boundary of ['before-write', 'yield', 'missing-yield'] as const) test(`audit stops all SQL after abort+close at ${boundary} await`, async () => {
    const { c } = contract(); const db = fixture(), id = state(db, 'input'); produced(db, id, 'input');
    if (boundary === 'before-write') db.query('UPDATE vector_provenance SET input_sha256=?').run(v!.inputFingerprint('wrong'));
    if (boundary === 'missing-yield') db.exec('DELETE FROM vector_provenance');
    const signal = new AbortController(), dispose = async () => { signal.abort(); close(db); };
    const result = await c.auditVectorCurrency(db, 'vec_state_entries', { signal: signal.signal,
      beforeConditionalWrite: boundary === 'before-write' ? dispose : undefined,
      yield: boundary !== 'before-write' ? dispose : noYield });
    expect(result.interrupted).toBe(true);
  });

  test('final completion recount notices work introduced across an audit await', async () => {
    const { c } = contract(); const db = fixture(), id = state(db, 'already produced'); produced(db, id, 'already produced');
    let once = false;
    const result = await c.runVectorCurrencyJob(db, new Provider(), { yield: async () => {
      if (!once) { once = true; legacy(db, 'vec_project_files', file(db, 'arrived during audit')); }
    } });
    expect(result).toMatchObject({ done: false, remainingCohorts: 1 });
    expect(db.query("SELECT value FROM project_meta WHERE key='vector_job_completed_at'").get()).toBeNull();
  });
});

describe('CP106 one-time state refresh, counters and resumability', () => {
  test('refreshes current active modified-newest; retired legacy remains and terminal next start loads no model', async () => {
    const { c } = contract(); const db = fixture(), p = new Provider();
    const old = state(db, 'older'), recent = state(db, 'newer'), retired = state(db, 'retired', true);
    for (const id of [old, recent, retired]) legacy(db, 'vec_state_entries', id);
    db.query('UPDATE state_entries SET modified_at=? WHERE id=?').run('2026-01-01T00:00:00Z', old);
    db.query('UPDATE state_entries SET modified_at=? WHERE id=?').run('2026-02-01T00:00:00Z', recent);
    const result = await c.runVectorCurrencyJob(db, p, { batchSize: 1, yield: noYield });
    expect(p.batchCalls.slice(0, 2)).toEqual([['newer'], ['older']]); expect(result).toMatchObject({ refreshed: 2, retiredLegacy: 1, currentLegacy: 0, done: true });
    expect(provenance(db, 'vec_state_entries', retired).basis).toBe('legacy');
    const again = new Provider(); expect((await c.runVectorCurrencyJob(db, again)).done).toBe(true);
    expect(again.scalarCalls.length + again.batchCalls.length).toBe(0); expect(c.vectorCurrencyJobWork(db).eligible).toBe(0);
    const receipt = JSON.parse(db.query<any, []>("SELECT value FROM project_meta WHERE key='vector_job_completed_at'").get().value);
    expect(receipt).toMatchObject({ refreshed: 2, retiredLegacy: 1 });
  });

  for (const race of ['source-change', 'new-producer', 'retire'] as const) test(`refresh rechecks prepared input and exact legacy PID under lock: ${race}`, async () => {
    const { c } = contract(); const db = fixture(), id = state(db, 'old input'); legacy(db, 'vec_state_entries', id); const p = new Provider();
    const result = await c.runVectorCurrencyJob(db, p, { yield: noYield, maxBatches: 1, beforeRefreshCommit: async () => {
      if (race === 'source-change') db.query('UPDATE state_entries SET content=? WHERE id=?').run('new input', id);
      if (race === 'new-producer') produced(db, id, 'old input');
      if (race === 'retire') db.query('UPDATE state_entries SET invalid_at=? WHERE id=?').run('2026-01-01T00:00:00Z', id);
    } });
    expect(result.refreshed).toBe(0); expect(result.skipped).toBe(1);
    if (race === 'source-change') expect(row(db, id).content).toBe('new input');
    if (race === 'new-producer') expect(provenance(db, 'vec_state_entries', id).basis).toBe('produced');
    if (race === 'retire') expect(provenance(db, 'vec_state_entries', id).basis).toBe('legacy');
  });
  test('U3 S4 row 9: state edited during inference reaches source_changed even if legacy PID survives', async () => {
    for (const changed of [false, true]) {
      const { c } = contract(), db = fixture(), id = state(db, 'old input'), p = new Provider();
      legacy(db, 'vec_state_entries', id);
      // Keep the exact PID to exercise the store guard, not only the job's earlier PID guard.
      db.exec('DROP TRIGGER vp_state_content');
      p.beforeReturn = kind => { if (kind === 'batch' && changed) db.query("UPDATE state_entries SET content='new input' WHERE id=?").run(id); };
      const result = await c.runVectorCurrencyJob(db, p, { yield: noYield, maxBatches: 1 });
      expect(result.refreshed).toBe(changed ? 0 : 1); expect(result.skipped).toBe(changed ? 1 : 0);
      expect(row(db, id).content).toBe(changed ? 'new input' : 'old input');
      expect(provenance(db, 'vec_state_entries', id).basis).toBe(changed ? 'legacy' : 'produced');
    }
  });

  test('first embedding failure leaves old status/vector unchanged, then resumes with committed cumulative counts', async () => {
    const { c } = contract(); const db = fixture(), id = state(db, 'resume'); const pid = legacy(db, 'vec_state_entries', id); const p = new Provider(); p.vector = null;
    const failed = await c.runVectorCurrencyJob(db, p, { yield: noYield });
    expect(failed).toMatchObject({ failed: 1, refreshed: 0, done: false });
    expect(row(db, id).embedding_status).toBe('complete'); expect(provenance(db, 'vec_state_entries', id).pid).toBe(pid);
    expect(db.query('SELECT rowid FROM vec_state_entries').all()).toHaveLength(1);
    p.vector = unit(); expect((await c.runVectorCurrencyJob(db, p, { yield: noYield })).done).toBe(true);
    expect(provenance(db, 'vec_state_entries', id).basis).toBe('produced');
  });

  test('refresh store failure rolls back status/vector/provenance and leaves the old compatible vector serving', async () => {
    const { c, v } = contract(); const db = fixture(), id = state(db, 'refresh rollback'), p = new Provider();
    const cohort = v.legacySpaceForBinding('webgpu/fp16')!;
    const pid = legacy(db, 'vec_state_entries', id, { binding: 'webgpu/fp16', cohort: cohort.spaceId, cosine: 0.8 });
    db.query(`INSERT INTO vector_legacy_provisional VALUES('vec_state_entries',?,?,'fixture',datetime('now'))`).run(cohort.spaceId, cohort.label);
    db.exec("CREATE TRIGGER fixture_refuse_refresh BEFORE INSERT ON vector_provenance WHEN NEW.basis='produced' BEGIN SELECT RAISE(ABORT,'refresh fault'); END");
    const result = await c.runVectorCurrencyJob(db, p, { yield: noYield });
    expect(result).toMatchObject({ refreshed: 0, failed: 1, done: false });
    expect(row(db, id).embedding_status).toBe('complete'); expect(provenance(db, 'vec_state_entries', id).pid).toBe(pid);
    expect(v.getEligibleVector(db, 'vec_state_entries', id, v.spaceFromAttribution(GPU))![0]).toBeCloseTo(0.8, 5);
    db.exec('DROP TRIGGER fixture_refuse_refresh');
    expect((await c.runVectorCurrencyJob(db, p, { yield: noYield })).done).toBe(true);
  });

  test('two refresh jobs condition on the exact legacy PID and commit one replacement/counter', async () => {
    const { c } = contract(); const db = fixture(), id = state(db, 'two refreshers'); legacy(db, 'vec_state_entries', id);
    const gates: Array<() => void> = []; let arrivals = 0;
    const hold = async () => { arrivals++; await new Promise<void>(resolve => gates.push(resolve)); };
    const first = c.runVectorCurrencyJob(db, new Provider(), { yield: noYield, beforeRefreshCommit: hold });
    const second = c.runVectorCurrencyJob(db, new Provider(), { yield: noYield, beforeRefreshCommit: hold });
    while (arrivals < 2) await Promise.resolve(); gates[0](); const a = await first; gates[1](); const b = await second;
    expect(a.refreshed + b.refreshed).toBe(1); expect(a.skipped + b.skipped).toBe(1);
    expect(provenance(db, 'vec_state_entries', id).basis).toBe('produced');
    expect(db.query<any, []>("SELECT value FROM project_meta WHERE key='vector_job_count:refreshed'").get().value).toBe('1');
  });

  test('CPU-only corpus refresh uses its own binding, never a GPU-produced replacement', async () => {
    const { c } = contract(); const db = fixture(), id = state(db, 'cpu input'), p = new Provider(); p.embeddingMode = 'cpu_only'; p.attribution = CPU;
    legacy(db, 'vec_state_entries', id, { binding: 'cpu/q8', cohort: v!.legacySpaceForBinding('cpu/q8')!.spaceId });
    db.query('UPDATE vector_table_spaces SET legacy_label=? WHERE vec_table=?').run(v!.legacySpaceForBinding('cpu/q8')!.label, 'vec_state_entries');
    expect((await c.runVectorCurrencyJob(db, p, { yield: noYield })).done).toBe(true);
    expect(provenance(db, 'vec_state_entries', id).execution_binding).toBe('cpu/q8');
    expect(v!.getEligibleVector(db, 'vec_state_entries', id, v!.spaceFromAttribution(CPU), 'cpu_only')).toEqual(unit());
    expect(v!.getEligibleVector(db, 'vec_state_entries', id)).toBeNull();
  });

  for (const boundary of ['inference', 'refresh-hook', 'yield', 'probe', 'sample', 'verdict', 'audit-yield'] as const) test(`job abort+close after ${boundary} await performs no late counts/meta SQL`, async () => {
    const { c } = contract(); const db = fixture(), p = new Provider(), signal = new AbortController();
    if (['inference', 'refresh-hook', 'yield'].includes(boundary)) legacy(db, 'vec_state_entries', state(db, 'state input'));
    else if (boundary === 'audit-yield') { const id = state(db, 'produced'); produced(db, id, 'produced'); }
    else legacy(db, 'vec_project_files', file(db, 'sample input'));
    const dispose = async () => { signal.abort(); close(db); };
    p.beforeReturn = async kind => { if ((boundary === 'inference' && kind === 'batch') || (boundary === 'probe' && kind === 'scalar') || (boundary === 'sample' && kind === 'batch')) await dispose(); };
    const result = await c.runVectorCurrencyJob(db, p, { signal: signal.signal,
      beforeRefreshCommit: boundary === 'refresh-hook' ? dispose : undefined,
      beforeVerdictCommit: boundary === 'verdict' ? dispose : undefined,
      yield: boundary === 'yield' || boundary === 'audit-yield' ? dispose : noYield });
    expect(result.interrupted).toBe(true); expect(result.done).toBe(false);
  });
});

describe('CP106 binding admission, sample veto and monotone publication', () => {
  for (const table of ['vec_project_files', 'vec_session_messages'] as const) {
    test(`U1 same binding + passing sample admits by binding and finishes: ${table}`, async () => {
      const { c, v } = contract(); const db = fixture(), p = new Provider();
      const cohort = v.legacySpaceForBinding(GPU.binding)!;
      const id = table === 'vec_project_files' ? file(db, 'compatible input') : session(db, 'compatible input');
      legacy(db, table, id, { cohort: cohort.spaceId, binding: GPU.binding, cosine: 0.99988 });
      const result = await c.runVectorCurrencyJob(db, p, { yield: noYield });
      const receipt = verdict(db, table, cohort.spaceId), basis = JSON.parse(receipt?.basis ?? '{}');
      expect(receipt?.verdict).toBe('admitted'); expect(basis.basis).toBe('binding');
      expect(basis.sampleSize).toBe(1); expect(basis.below9999).toBe(1);
      expect(basis.minimumCosine).toBeCloseTo(0.99988, 5);
      expect(result).toMatchObject({ checkedCohorts: 1, refusedCohorts: 0, remainingCohorts: 0, done: true });
      expect(v.getEligibleVector(db, table, id, v.spaceFromAttribution(GPU))).not.toBeNull();
      const next = new Provider(); expect((await c.runVectorCurrencyJob(db, next)).done).toBe(true);
      expect(next.scalarCalls.concat(next.batchCalls.flat())).toEqual([]);
    });

    test(`U1 same binding + failing sample is vetoed and logically queued: ${table}`, async () => {
      const { c, v } = contract(); const db = fixture(), p = new Provider();
      const cohort = v.legacySpaceForBinding(GPU.binding)!;
      const id = table === 'vec_project_files' ? file(db, 'stale compatible') : session(db, 'stale compatible');
      const pid = legacy(db, table, id, { cohort: cohort.spaceId, binding: GPU.binding, cosine: 0.98 });
      const result = await c.runVectorCurrencyJob(db, p, { yield: noYield });
      const receipt = verdict(db, table, cohort.spaceId), basis = JSON.parse(receipt?.basis ?? '{}');
      expect(receipt).toMatchObject({ verdict: 'refused', failing_pid: pid });
      expect(basis.basis).toBe('binding'); expect(basis.integrityVeto).toBe(true);
      expect(basis.minimumCosine).toBeCloseTo(0.98, 5);
      expect(result).toMatchObject({ checkedCohorts: 1, refusedCohorts: 1, remainingCohorts: 0, done: true });
      expect(v.getEligibleVector(db, table, id, v.spaceFromAttribution(GPU))).toBeNull();
      // Refusal queues derived work; it does not grant dispatch or alter the old source/vector.
      expect(provenance(db, table, id).pid).toBe(pid);
      const source = table === 'vec_project_files' ? 'project_files' : 'session_message_embeddings';
      expect(db.query<any, [number]>(`SELECT embedding_status FROM ${source} WHERE id=?`).get(id).embedding_status).toBe('complete');
    });
  }

  test('U1 unknown recorded binding + passing numerical sample is refused, not sentinel admission', async () => {
    const { c, v } = contract(); const db = fixture(), p = new Provider(), id = file(db, 'unrecognized binding');
    legacy(db, 'vec_project_files', id, { binding: 'unregistered/gpu', cosine: 1 });
    const result = await c.runVectorCurrencyJob(db, p, { yield: noYield });
    expect(verdict(db).verdict).toBe('refused'); expect(p.batchCalls).toEqual([]);
    expect(result).toMatchObject({ refusedCohorts: 1, remainingCohorts: 0, done: true });
    expect(v.getEligibleVector(db, 'vec_project_files', id, v.spaceFromAttribution(GPU))).toBeNull();
  });

  for (const [cosine, disposition] of [[0.99988, 'admitted'], [0.98, 'refused']] as const) test(`unknown physical precision control ${cosine} is ${disposition}, independent of 0.9999 reporting`, async () => {
    const { c, v } = contract(); const db = fixture(), id = file(db, 'unknown input'); legacy(db, 'vec_project_files', id, { cosine }); const p = new Provider();
    expect(v.getEligibleVector(db, 'vec_project_files', id, v.spaceFromAttribution(GPU))).toBeNull();
    const result = await c.runVectorCurrencyJob(db, p, { yield: noYield });
    const receipt = verdict(db), basis = JSON.parse(receipt.basis);
    expect(receipt.verdict).toBe(disposition); expect(basis.basis).toBe('sample');
    expect(basis.sampleSize).toBe(1); expect(basis.below9999).toBe(1);
    expect(basis.minimumCosine).toBeCloseTo(cosine, 5); expect(result.done).toBe(true);
    expect(!!v.getEligibleVector(db, 'vec_project_files', id, v.spaceFromAttribution(GPU))).toBe(disposition === 'admitted');
    expect(provenance(db, 'vec_project_files', id).basis).toBe('legacy');
  });

  test('known q8 cosine=1 is refused/queued without numerical admission; sentinel known binding cannot launder it', async () => {
    const { c, v } = contract(); const db = fixture(), p = new Provider(), cohort = v.legacySpaceForBinding('cpu/q8')!.spaceId;
    const known = file(db, 'known cpu sample would numerically pass'), unknownKnown = session(db, 'sentinel with known CPU binding');
    legacy(db, 'vec_project_files', known, { cohort, binding: 'cpu/q8' }); legacy(db, 'vec_session_messages', unknownKnown, { binding: 'cpu/q8' });
    expect(unit()[0] * unit()[0]).toBe(1); // the disallowed numeric arm would pass, not a threshold failure
    const result = await c.runVectorCurrencyJob(db, p, { yield: noYield });
    expect(result).toMatchObject({ refusedCohorts: 2, done: true }); expect(p.batchCalls).toEqual([]);
    expect(verdict(db, 'vec_project_files', cohort).verdict).toBe('refused'); expect(verdict(db, 'vec_session_messages').verdict).toBe('refused');
    expect(provenance(db, 'vec_session_messages', unknownKnown).execution_binding).toBe('cpu/q8');
    // A contrary stored verdict is no authority for either recorded binding or label.
    db.exec("UPDATE vector_legacy_verdicts SET verdict='admitted'");
    expect(v.getEligibleVector(db, 'vec_project_files', known, v.spaceFromAttribution(GPU))).toBeNull();
    expect(v.getEligibleVector(db, 'vec_session_messages', unknownKnown, v.spaceFromAttribution(GPU))).toBeNull();
  });

  for (const n of [0, 7, 250]) test(`sample physical rows only, 100 oldest +100 random without replacement: ${n} physical`, async () => {
    const { c } = contract(); const db = fixture(), phantom = file(db, 'phantom'); legacy(db, 'vec_project_files', phantom, { physical: false });
    for (let i = 0; i < n; i++) legacy(db, 'vec_project_files', file(db, `physical-${i}`));
    const p = new Provider(); expect((await c.runVectorCurrencyJob(db, p, { yield: noYield })).done).toBe(true);
    const texts = p.batchCalls.flat(); expect(texts).toHaveLength(Math.min(n, 200)); expect(new Set(texts).size).toBe(texts.length); expect(texts).not.toContain('phantom');
    if (n >= 200) for (let i = 0; i < 100; i++) expect(texts).toContain(`physical-${i}`);
    const basis = JSON.parse(verdict(db).basis); expect(basis.sampleSize).toBe(Math.min(n, 200));
    if (!n) expect(basis.note).toBe('no physical vectors');
  });

  for (const race of ['new-cohort-row', 'new-producer', 'source-replacement'] as const) test(`sample publication rechecks snapshot/PID/input: ${race}`, async () => {
    const { c } = contract(); const db = fixture(), id = file(db, 'sampled'); legacy(db, 'vec_project_files', id); const p = new Provider();
    const result = await c.runVectorCurrencyJob(db, p, { yield: noYield, beforeVerdictCommit: async () => {
      if (race === 'new-cohort-row') legacy(db, 'vec_project_files', file(db, 'arrived after sample'));
      if (race === 'new-producer') expect(v!.storeVector(db, { table: 'vec_project_files', rowid: id, sourceText: 'sampled', vector: unit(), attribution: GPU, path: 'scalar', replace: true }).stored).toBe(true);
      if (race === 'source-replacement') { db.query("UPDATE project_files SET chunk_content='new sampled text' WHERE id=?").run(id);
        db.query(`INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,basis) VALUES('vec_project_files',?,?,'legacy')`).run(id, UNKNOWN); }
    } });
    expect(verdict(db)).toBeNull(); expect(result.skipped).toBe(1);
    expect(result.done).toBe(race === 'new-producer');
  });

  for (const order of ['pass-first', 'fail-first'] as const) test(`two actual jobs converge on refusal in ${order} order; ordinary resume never re-admits`, async () => {
    const { c } = contract(); const db = fixture(), id = file(db, 'shared sample'); legacy(db, 'vec_project_files', id);
    const pass = new Provider(), fail = new Provider(); fail.vector = unit(0.98);
    const gates: Array<() => void> = []; let arrivals = 0;
    const hold = async () => { arrivals++; await new Promise<void>(resolve => gates.push(resolve)); };
    const passing = c.runVectorCurrencyJob(db, pass, { yield: noYield, beforeVerdictCommit: hold });
    const failing = c.runVectorCurrencyJob(db, fail, { yield: noYield, beforeVerdictCommit: hold });
    while (arrivals < 2) await Promise.resolve();
    gates[order === 'pass-first' ? 0 : 1](); await (order === 'pass-first' ? passing : failing);
    gates[order === 'pass-first' ? 1 : 0](); await (order === 'pass-first' ? failing : passing);
    expect(verdict(db).verdict).toBe('refused');
    db.query("DELETE FROM vector_provenance WHERE vec_table='vec_project_files'").run();
    db.query(`INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,basis) VALUES('vec_project_files',?,?,'legacy')`).run(id, UNKNOWN);
    await c.runVectorCurrencyJob(db, new Provider(), { yield: noYield }); expect(verdict(db).verdict).toBe('refused');
    expect(c.publishLegacyVerdict(db, 'vec_project_files', UNKNOWN, v!.spaceFromAttribution(GPU)!, {
      verdict: 'admitted', sampleSize: 1, minimumCosine: 1, below9999: 0, failingPid: null, basis: 'passing after correction is not reassessment authority' })).toBe(false);
  });

  test('same-count nonsampled replacement is caught by monotonically increasing cohort PID, not sampled-row luck', async () => {
    const { c } = contract(); const db = fixture();
    for (let i = 0; i < 250; i++) legacy(db, 'vec_project_files', file(db, `counter-${i}`));
    const p = new Provider();
    const result = await c.runVectorCurrencyJob(db, p, { yield: noYield, beforeVerdictCommit: async () => {
      const sampled = new Set(p.batchCalls.flat());
      const unsampled = db.query<any, []>(`SELECT p.pid,f.chunk_content FROM vector_provenance p JOIN project_files f ON f.id=p.vec_rowid
        WHERE p.vec_table='vec_project_files' ORDER BY p.pid`).all().find(row => !sampled.has(row.chunk_content));
      expect(unsampled).toBeDefined(); db.query('DELETE FROM vector_provenance WHERE pid=?').run(unsampled.pid);
      legacy(db, 'vec_project_files', file(db, 'counter-new'));
    } });
    expect(result).toMatchObject({ skipped: 1, done: false, remainingCohorts: 1 }); expect(verdict(db)).toBeNull();
  });

  test('refusal cannot publish for a retired failing PID, whereas the live exact failing record can', () => {
    const { c, v } = contract(); const db = fixture(), id = file(db, 'old failing sample'), pid = legacy(db, 'vec_project_files', id);
    const check = { verdict: 'refused' as const, sampleSize: 1, minimumCosine: 0.98, below9999: 1, failingPid: pid, basis: 'fixture failure' };
    db.query('DELETE FROM vector_provenance WHERE pid=?').run(pid);
    const newPid = Number(db.query(`INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,basis) VALUES('vec_project_files',?,?,'legacy')`).run(id, UNKNOWN).lastInsertRowid);
    expect(c.publishLegacyVerdict(db, 'vec_project_files', UNKNOWN, v.spaceFromAttribution(GPU)!, check)).toBe(false);
    expect(verdict(db)).toBeNull();
    expect(c.publishLegacyVerdict(db, 'vec_project_files', UNKNOWN, v.spaceFromAttribution(GPU)!, { ...check, failingPid: newPid })).toBe(true);
    expect(verdict(db).verdict).toBe('refused');
  });

  test('static foreign-label work is reported, not silently declared complete or dispatched', async () => {
    const { c, v } = contract(); const db = fixture(), id = state(db, 'foreign state'), p = new Provider();
    legacy(db, 'vec_state_entries', id, { binding: 'cpu/q8', cohort: v.legacySpaceForBinding('cpu/q8')!.spaceId });
    db.query('UPDATE vector_table_spaces SET legacy_label=? WHERE vec_table=?').run(v.legacySpaceForBinding('cpu/q8')!.label, 'vec_state_entries');
    expect(c.vectorCurrencyJobWork(db)).toMatchObject({ currentLegacy: 1, eligible: 0 });
    expect((await c.runVectorCurrencyJob(db, p, { yield: noYield })).done).toBe(false); expect(p.scalarCalls.concat(p.batchCalls.flat())).toEqual([]);
  });
});
