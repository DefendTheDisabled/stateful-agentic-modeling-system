/** CP-stm-084 fixtures deliberately use only APIs present at 325bf41. */
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb, seedProjectMeta } from './test-helpers.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { openFederation, registerProject, closeCachedTargetDbs } from '../../src/core/federation.js';
import { applySchema, applyVecSchema, installProvenanceTriggers } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { TEST_VECTOR_ATTRIBUTION, attestTestVectors } from './cp106-vectors.js';
import { stampAsWriteTarget } from './migration-receipt.js';

export const UUID = '11111111-1111-4111-8111-111111111111';
export const OTHER = '22222222-2222-4222-8222-222222222222';
export const longContent = 'An independently evidenced state and its qualifications. '.repeat(60);
export function meta(db: Database, key: string, value: string) {
  db.run('INSERT INTO project_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, value]);
}
export function fixture() {
  const { db, vecAvailable } = createTestDb();
  // CP-stm-106 G1: every migrated database carries the provenance invalidation triggers (migration 18,
  // §2.4.2); the bare-CORE helper does not, so this fixture opts in (as cp106-writer-fixture does).
  installProvenanceTriggers(db);
  seedProjectMeta(db, 'own-internal');
  meta(db, 'project_name', 'own-name');
  meta(db, 'project_uuid', UUID);
  db.run("INSERT INTO sessions(id,session_index,started_at,last_activity_at) VALUES ('cp084-session',25,datetime('now'),datetime('now'))");
  return { db, vecAvailable };
}
export function seed(db: Database, n: number, fields: Record<string, any> = {}): string {
  const row = { entry_id: `${UUID}:${n}`, type: 'observation', title: 'Old title', content: longContent,
    section: 'Observations', actor_type: 'agent', confidence: 0.87, confidence_source: 'explicit',
    tags: '["old"]', triggers: '["old phrase"]', estimated_tokens: 750, compact_summary: 'The previous faithful summary.',
    metadata: '{"compact_summary_source":"agent_generated"}', ...fields };
  const keys = Object.keys(row);
  db.run(`INSERT INTO state_entries(${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, Object.values(row));
  return row.entry_id;
}
export function body(db: Database, entry_id: string): any {
  return db.query<any, [string]>('SELECT * FROM state_entries WHERE entry_id=?').get(entry_id);
}
/** Every table's rows, for "nothing was written" checks. A tool call, even a refused one, refreshes the session's
 * activity heartbeat (sessions.last_activity_at) to the current second; that column is left out so the check does not
 * fail when a call crosses a second boundary. Every other column, including the session's write counters, still counts. */
export function snapshot(db: Database): string {
  const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return JSON.stringify(tables.map(({ name }) => [name, db.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).all()
    .map(row => {
      if (name !== 'sessions') return JSON.stringify(row);
      const { last_activity_at: _heartbeat, ...rest } = row;
      return JSON.stringify(rest);
    }).sort()]));
}
export const ctx: any = { sessionID: 'cp084-session', messageID: 'cp084-carrier', agent: 'state-manager',
  directory: '', worktree: '', abort: new AbortController().signal, metadata() {}, async ask() {} };
export function tools(db: Database, extras: Record<string, any> = {}) {
  return createOpenCodeTools({ db, readDb: db, sessionManager: new SessionManager(), embeddingProvider: null,
    federationDb: null, projectPath: 'C:/cp084-fixture', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS, ...extras });
}
export function vector(cosine = 1): Float32Array {
  const v = new Float32Array(768); v[0] = cosine; v[1] = Math.sqrt(1 - cosine * cosine); return v;
}
export function provider(v = vector()): EmbeddingProvider {
  return { dimensions: 768, modelId: 'deterministic-fixture', async embedDocument() { return v; }, async embedQuery() { return v; } };
}
export function vectorFor(db: Database, id: string, v = vector()) {
  db.run('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)', [body(db, id).id, v]);
}
/** CP-stm-106 G1: a provider whose document and question vectors carry the synthetic test space (§2.4.3-2.4.4). */
export function attributedProvider(v = vector()): EmbeddingProvider {
  const attributed = async () => ({ vector: v, binding: TEST_VECTOR_ATTRIBUTION.binding, attribution: TEST_VECTOR_ATTRIBUTION });
  return { dimensions: 768, modelId: EMBEDDING_MODEL_ID, embeddingMode: 'gpu', async embedDocument() { return v; }, async embedQuery() { return v; },
    embedDocumentAttributed: attributed, embedQueryAttributed: attributed };
}
/** CP-stm-106 G1: {@link vectorFor} plus the provenance a producing build records; marks the row complete. */
export function attestedVectorFor(db: Database, id: string, v = vector()) {
  vectorFor(db, id, v);
  attestTestVectors(db, 'vec_state_entries', [body(db, id).id]);
}
export function federationFixture() {
  const root = mkdtempSync(join(tmpdir(), 'cp084-'));
  const fed = openFederation(root);
  /**
   * Release item D: stamped as every SAMS database is, since the migration gate refuses a write target with tables but no
   * stamps. A project whose files a test indexes asks for `stamped: false`: stamps over applySchema claim a file-layout
   * migration whose receipt it never wrote (tests/fixtures/migration-receipt.ts).
   */
  function project(name: string, uuid: string, options: { stamped?: boolean } = {}) {
    const path = join(root, name); mkdirSync(join(path, '.state'), { recursive: true });
    const dbPath = join(path, '.state', 'sams.db');
    const db = new Database(dbPath, { create: true });
    applySchema(db); if (loadExtensions(db).vecLoaded) applyVecSchema(db);
    if (options.stamped !== false) stampAsWriteTarget(db);
    installProvenanceTriggers(db); // CP-stm-106 G1: as every migrated project database has (§2.4.2)
    seedProjectMeta(db, name); meta(db, 'project_name', name); meta(db, 'project_uuid', uuid);
    registerProject(fed, uuid, path, name);
    return { db, path, dbPath };
  }
  // The package isolation supervisor removes its owner-marked run root after child exit.
  // Windows SQLite statements can outlive close() until GC; per-test rm masks assertion results.
  return { root, fed, project, close() { closeCachedTargetDbs(); fed.close(); } };
}
