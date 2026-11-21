/** Temporary other-project handles must release the actual file, without relying on GC. */
import { describe, expect, test, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { renameSync } from 'node:fs';
import { getState } from '../../src/read/tools.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import { hybridSearch } from '../../src/read/search.js';
import { getStatus } from '../../src/read/status.js';
import { sessionSearchWithProject } from '../../src/session/session-access.js';
import { logMode3Retrievals } from '../../src/plugin/tools.js';
import { executeFileSearch, executeFileSearchAsync } from '../../src/files/search.js';
import type { EmbeddingProvider, FileSearchParams } from '../../src/types.js';
import { fixture, federationFixture, seed, meta, vector, UUID, OTHER } from '../fixtures/cp084.js';
import { certifyTestSessions } from '../session/session-test-helpers.js';
import { attestTestVectors, TEST_VECTOR_ATTRIBUTION } from '../fixtures/cp106-vectors.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';

// POSIX permits rename of an open file, so it cannot discriminate this Bun/SQLite lifetime bug.
const windows = process.platform === 'win32' ? test : test.skip;
const context = { session_index: 7, current_phase: null, project_id: 'own-name', project_uuid: UUID };
function renameAndRestore(path: string): void {
  renameSync(path, `${path}.moved`);
  renameSync(`${path}.moved`, path);
}
function withRemote(run: (w: ReturnType<typeof world>) => unknown | Promise<unknown>): Promise<void> {
  const w = world();
  return Promise.resolve().then(() => run(w)).then(() => {}).finally(() => {
    // GC is allowed only after the tested call AND its immediate rename observation.
    Bun.gc(true); w.remote.db.close(); w.local.close(); w.fed.close();
  });
}
function world() {
  // Reads only, files included: unstamped, as before release item D (tests/fixtures/cp084.ts).
  const local = fixture().db, fed = federationFixture(), remote = fed.project('other', OTHER, { stamped: false });
  meta(remote.db, 'session_counter', '100');
  return { local, fed, remote };
}
function releaseSetup(w: ReturnType<typeof world>): void {
  w.remote.db.close(); Bun.gc(true);
  // Discriminating positive control: fixture setup itself must not hold the file.
  expect(() => renameAndRestore(w.remote.dbPath)).not.toThrow();
}
function released(w: ReturnType<typeof world>): void {
  // Deliberately synchronous: no GC, sleep, retry, or other work between call and rename.
  expect(() => renameAndRestore(w.remote.dbPath)).not.toThrow();
}
function inspect(w: ReturnType<typeof world>, run: (db: Database) => void): void {
  const db = new Database(w.remote.dbPath, { readonly: true });
  try { run(db); } finally { db.close(); }
}
function remoteEntry(w: ReturnType<typeof world>, n = 1, fields: Record<string, unknown> = {}): string {
  return seed(w.remote.db, n, { entry_id: `${OTHER}:${n}`, content: 'lifecycle original', ...fields });
}

describe('Windows no-GC rename instrument calibration', () => {
  for (const kind of ['prepare', 'query', 'finalize'] as const) {
    windows(`${kind}: only an unfinalized prepare keeps the closed database EBUSY`, () => withRemote(w => {
      remoteEntry(w); releaseSetup(w);
      const db = new Database(w.remote.dbPath, { readonly: true });
      const statement = kind === 'query' ? db.query('SELECT entry_id FROM state_entries') : db.prepare('SELECT entry_id FROM state_entries');
      expect(statement.all()).toHaveLength(1);
      if (kind === 'finalize') statement.finalize();
      db.close();
      if (kind === 'prepare') {
        let failure: unknown;
        try { renameAndRestore(w.remote.dbPath); } catch (error) { failure = error; }
        expect(failure).toMatchObject({ code: 'EBUSY' });
        // Keep the confusable negative alive until after observation; finalize then proves release.
        statement.finalize(); released(w);
      } else released(w);
    }));
  }
});

describe('Windows transient get_state and rating connections', () => {
  for (const kind of ['active', 'supersede', 'merge', 'missing', 'history-error', 'replacement-error'] as const) {
    windows(`get_state ${kind} closes all resolver/replacement/detail statements`, () => withRemote(w => {
      const id = remoteEntry(w), old = w.remote.db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(id)!.id;
      if (kind === 'supersede' || kind === 'merge') {
        w.remote.db.run("UPDATE state_entries SET invalid_at='2001-01-01', epistemic_status='superseded' WHERE id=?", [old]);
        remoteEntry(w, 2, kind === 'supersede' ? { supersedes_id: old } : { metadata: JSON.stringify({ merge_sources: [id] }) });
        if (kind === 'merge') w.remote.db.run('INSERT INTO state_lineage(synthesized_state_entry_id,source_state_entry_id,contribution_type) VALUES (?,?,?)', [old + 1, old, 'supporting']);
      }
      if (kind === 'history-error') w.remote.db.exec('DROP TABLE state_history');
      if (kind === 'replacement-error') {
        w.remote.db.run("UPDATE state_entries SET invalid_at='2001-01-01', epistemic_status='superseded' WHERE id=?", [old]);
        w.remote.db.exec('DROP TABLE state_lineage');
      }
      releaseSetup(w);
      const result = getState(w.local, { entry_ids: [`other:${kind === 'missing' ? 999 : 1}`], include_history: true, include_lineage: true, include_related: true }, w.fed.fed);
      released(w);
      expect(result.entries).toHaveLength(1);
      const row = result.entries[0];
      if (kind === 'missing') expect(row.error).toContain('Entry not found');
      else if (kind === 'history-error') expect(row.error).toContain('state_history');
      else if (kind === 'replacement-error') expect(row.error).toContain('state_lineage');
      else {
        expect(row.entry_id).toBe(id); expect(row.history).toEqual([]); expect(row.related_entries).toEqual([]);
        if (kind !== 'active') expect(row).toMatchObject({ superseded_by: `${OTHER}:2`, superseded_via: kind, current_successor: `${OTHER}:2` });
      }
    }));
  }

  for (const fail of [false, true]) {
    windows(`remote rating ${fail ? 'rollback/error' : 'success'} releases its preflight and writable handles`, () => withRemote(w => {
      remoteEntry(w);
      if (fail) w.remote.db.exec("CREATE TRIGGER fixture_rating_failure BEFORE INSERT ON retrieval_feedback BEGIN SELECT RAISE(ABORT, 'fixture rating failure'); END");
      releaseSetup(w);
      let result: ReturnType<typeof rateRetrieval> | undefined, failure: unknown;
      try { result = rateRetrieval(w.local, { entry_id: 'other:1', useful_score: 0.8, retrieval_mode: 'direct_get' }, undefined, w.fed.fed); }
      catch (error) { failure = error; }
      released(w);
      if (fail) expect((failure as Error)?.message).toContain('fixture rating failure');
      else { expect(failure).toBeUndefined(); expect(result?.rating_zone).toBe('high_utility'); }
      inspect(w, db => {
        // CP-stm-090 B-N1: success writes the feedback row only; no counter or coordinate either way.
        expect(db.query('SELECT access_count, last_useful_accessed_session_index FROM state_entries').get())
          .toEqual({ access_count: 0, last_useful_accessed_session_index: null });
        expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM retrieval_feedback').get()!.n).toBe(fail ? 0 : 1);
      });
    }));
  }
});

describe('Windows transient Mode-3 batches', () => {
  windows('Mode-3 preflight execution failure closes its statement without opening a writable batch', () => withRemote(w => {
    const id = remoteEntry(w); remoteEntry(w, 2); releaseSetup(w);
    const fault = new Error('fixture preflight read failure');
    let fired = 0, reachedWrites = false;
    const wrap = (statement: any, sql: string) => /^\s*SELECT id, type FROM state_entries WHERE entry_id = \?\s*$/.test(sql)
      ? new Proxy(statement, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'get') return (...args: unknown[]) => {
          if (args[0] === `${OTHER}:2`) { fired++; throw fault; }
          return value.apply(target, args);
        };
        return typeof value === 'function' ? value.bind(target) : value;
      } }) : statement;
    const query = Database.prototype.query, prepare = Database.prototype.prepare;
    // Both methods are interposed so this tests the same execution fault before and after the fix.
    const querySpy = spyOn(Database.prototype, 'query').mockImplementation(function(this: Database, sql: string, ...args: any[]) {
      return wrap((query as any).call(this, sql, ...args), sql);
    } as any);
    const prepareSpy = spyOn(Database.prototype, 'prepare').mockImplementation(function(this: Database, sql: string, ...args: any[]) {
      return wrap((prepare as any).call(this, sql, ...args), sql);
    } as any);
    try {
      logMode3Retrievals(w.local, [{ entry_id: id, content: 'original' }, { entry_id: `${OTHER}:2`, content: 'original' }], 'lifecycle-session', w.fed.fed,
        { afterPreflight() { reachedWrites = true; } });
      released(w);
      expect(fired).toBe(1); expect(reachedWrites).toBe(false);
      inspect(w, db => expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM injection_log').get()!.n).toBe(0));
    } finally { querySpy.mockRestore(); prepareSpy.mockRestore(); }
  }));

  for (const boundary of ['preflight-only', 'writable-revalidation', 'batch-rollback', 'success'] as const) {
    windows(`Mode-3 ${boundary} releases preflight, lookup and batch statements`, () => withRemote(w => {
      const id = remoteEntry(w); remoteEntry(w, 2);
      if (boundary === 'batch-rollback') w.remote.db.exec(`CREATE TRIGGER fixture_batch_failure BEFORE INSERT ON injection_log
        WHEN NEW.state_entry_id = 2 BEGIN SELECT RAISE(ABORT, 'fixture batch failure'); END`);
      releaseSetup(w);
      const fault = new Error('stop after preflight');
      let sawBoundary = false, failure: unknown;
      try {
        logMode3Retrievals(w.local, [{ entry_id: id, content: 'lifecycle original' }, { entry_id: `${OTHER}:2`, content: 'lifecycle original' }], 'lifecycle-session', w.fed.fed, {
          afterPreflight() { if (boundary === 'preflight-only') { sawBoundary = true; throw fault; } },
          afterRemoteWritableOpen(_project, db) {
            if (boundary === 'writable-revalidation') { sawBoundary = true; db.run('DELETE FROM state_entries WHERE entry_id=?', [id]); }
          },
          afterBatchBegin() { if (boundary === 'batch-rollback' || boundary === 'success') sawBoundary = true; },
        });
      } catch (error) { failure = error; }
      released(w);
      expect(sawBoundary).toBe(true);
      expect(failure).toBe(boundary === 'preflight-only' ? fault : undefined);
      inspect(w, db => {
        expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM injection_log').get()!.n).toBe(boundary === 'success' ? 2 : 0);
        // CP-stm-090 A-W1: a committed batch logs its rows and bumps no access_count.
        expect(db.query<{ n: number }, []>('SELECT COALESCE(SUM(access_count),0) AS n FROM state_entries').get()!.n).toBe(0);
      });
    }));
  }
});

describe('Windows transient state-search successor and replay statements', () => {
  for (const kind of ['address', 'query', 'metadata', 'pointer-error', 'replay', 'replay-error'] as const) {
    windows(`state search ${kind} releases the remote lease including transitive helpers`, () => withRemote(async w => {
      const id = remoteEntry(w, 1, { invalid_at: '2001-01-01 00:00:00', epistemic_status: 'superseded', created_at: '1999-01-01 00:00:00' });
      if (kind !== 'pointer-error' && kind !== 'replay-error') remoteEntry(w, 2, { supersedes_id: 1, created_at: '2002-01-01 00:00:00' });
      if (kind === 'replay') w.remote.db.run(`INSERT INTO state_history(state_entry_id,sequence_number,field_changed,old_value,new_value,actor_type,created_at)
        VALUES (1,1,'epistemic_status','verified','superseded','agent','2001-01-01 00:00:00')`);
      if (kind === 'pointer-error' || kind === 'replay-error') w.remote.db.exec('DROP TABLE state_lineage');
      releaseSetup(w);
      const result = await hybridSearch(w.local, { ...(kind === 'metadata' ? {} : { query: kind === 'address' ? 'other:1' : 'lifecycle' }),
        cross_project: true, project_ids: ['other'], include_archived: true }, null, context, false, w.fed.fed, undefined, undefined,
        kind.startsWith('replay') ? { asOf: '2000-01-01', idLookup: false } : undefined);
      released(w);
      if (kind === 'replay-error') {
        expect(result.results).toEqual([]); expect(result.sources?.not_searched).toContainEqual(expect.objectContaining({ project: 'other', reason: 'error' }));
      } else {
        const old = result.results.find(row => row.entry_id === id);
        expect(old).toBeDefined();
        if (kind === 'pointer-error') expect(old).not.toHaveProperty('superseded_by');
        else expect(old?.superseded_by).toBe(`${OTHER}:2`);
      }
    }));
  }
});

function seedFile(db: Database): void {
  db.run(`INSERT INTO project_file_manifest(id,file_path,file_hash,file_mtime,file_size,file_category,write_authority)
    VALUES (1,'docs/lifecycle.md','lifecycle-hash',0,30,'project_file','project')`);
  db.run(`INSERT INTO project_files(id,file_id,section_key,section_hash,chunk_index,chunk_content,section_heading,line_start,line_end)
    VALUES (1,1,'lifecycle','lifecycle-hash',0,'lifecycle file body','Lifecycle',1,3)`);
  db.run('INSERT INTO vec_project_files(rowid,chunk_embedding) VALUES (?,?)', [1, vector()]);
  // CP-stm-106 G1 (§2.4.3-§2.4.4): a planted vector is compared only with produced provenance.
  attestTestVectors(db, 'vec_project_files', [1]);
}

describe('Windows transient file-search statements', () => {
  for (const kind of ['keyword', 'filtered-keyword', 'filtered-empty', 'semantic', 'filtered-semantic', 'manifest-error', 'inference-error'] as const) {
    windows(`file search ${kind} releases manifest, keyword and semantic statements`, () => withRemote(async w => {
      seedFile(w.remote.db);
      if (kind === 'manifest-error') w.remote.db.exec('DROP TABLE project_file_manifest');
      releaseSetup(w);
      const params: FileSearchParams = { query: kind.includes('semantic') ? 'unmatched' : 'lifecycle', project_ids: ['other'],
        ...(kind.startsWith('filtered') || kind === 'inference-error' ? { file_path_pattern: kind === 'filtered-empty' ? 'missing/*' : 'docs/*' } : {}) };
      let result: ReturnType<typeof executeFileSearch> | undefined, failure: unknown, inferred = false;
      // Deterministic vector/fault only: no embedding backend, model, GPU, or external provider is loaded.
      // CP-stm-106 G1: queries are embedded only through embedQueryAttributed, in the vectors' (synthetic) space.
      const stub: EmbeddingProvider = { dimensions: 768, modelId: EMBEDDING_MODEL_ID,
        async embedDocument() { throw new Error('unused'); }, async embedQuery() {
          inferred = true; if (kind === 'inference-error') throw new Error('fixture inference failure'); return vector();
        },
        async embedQueryAttributed(text: string) {
          return { vector: await this.embedQuery(text), binding: TEST_VECTOR_ATTRIBUTION.binding, attribution: TEST_VECTOR_ATTRIBUTION };
        } };
      try {
        result = kind.includes('semantic') || kind === 'inference-error'
          ? await executeFileSearchAsync(w.local, params, stub, context, w.fed.fed)
          : executeFileSearch(w.local, params, null, context, w.fed.fed);
      } catch (error) { failure = error; }
      released(w);
      if (kind === 'inference-error') {
        expect(inferred).toBe(true); expect((failure as Error)?.message).toBe('fixture inference failure');
      } else {
        expect(failure).toBeUndefined();
        if (kind === 'manifest-error') expect(result?.sources?.not_searched).toContainEqual(expect.objectContaining({ project: 'other', reason: 'error' }));
        else if (kind === 'filtered-empty') expect(result?.results).toEqual([]);
        else {
          expect(result?.results).toHaveLength(1);
          expect(result?.results[0]).toMatchObject({ file_path: 'docs/lifecycle.md', project_id: OTHER,
            match_type: kind.includes('semantic') ? 'semantic' : 'keyword' });
          if (kind.includes('semantic')) expect(inferred).toBe(true);
        }
      }
    }));
  }
});

describe('Windows already-cached transient routes stay released', () => {
  for (const fail of [false, true]) {
    windows(`remote status ${fail ? 'error' : 'success'} releases its report/curation statements`, () => withRemote(async w => {
      remoteEntry(w);
      // CP-stm-086 B1: status now reports a missing session table as an anomaly (a deferred
      // re-creation), so the error is forced through the state-entry count instead.
      if (fail) w.remote.db.exec('DROP TABLE state_entries');
      releaseSetup(w);
      const result = await getStatus({ readDb: w.local, federationDb: w.fed.fed,
        projectPath: 'C:/lifecycle-fixture', embeddingProvider: null }, { projects: ['other'] });
      released(w);
      if (fail) expect(result.projects[0]).toHaveProperty('error');
      else { expect(result.projects[0]).toHaveProperty('identity.name', 'other'); expect(result.projects[0]).toHaveProperty('curation'); }
    }));
  }
  for (const scope of ['single', 'all'] as const) {
    for (const fail of [false, true]) {
      windows(`remote session search ${scope} ${fail ? 'enrichment error' : 'success'} releases its statements`, () => withRemote(async w => {
        w.remote.db.run(`INSERT INTO session_message_embeddings(id,session_id,message_index,chunk_index,role,content_hash,content_preview,embedding_status)
          VALUES (1,'lifecycle-session',0,0,'user','lifecycle-hash','lifecycle transcript','complete')`);
        w.remote.db.run(`INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content)
          VALUES (1,'lifecycle-session',0,0,'lifecycle transcript')`);
        certifyTestSessions(w.remote.db, ['lifecycle-session']); // CP-stm-094 E: an own session
        if (fail) w.remote.db.exec('DROP TABLE session_message_embeddings');
        releaseSetup(w);
        let result: Awaited<ReturnType<typeof sessionSearchWithProject>> | undefined, failure: unknown;
        try {
          result = await sessionSearchWithProject(w.local, w.local, null, { query: 'lifecycle' }, scope === 'all'
            ? { scope: 'all' } : { scope: 'single', projectPath: w.remote.path, samsDbPath: w.remote.dbPath,
              samsProjectUuid: OTHER, opencodeProjectId: null, projectName: 'other' }, w.fed.fed);
        } catch (error) { failure = error; }
        released(w);
        if (scope === 'single') {
          if (fail) expect((failure as Error)?.message).toContain('session_message_embeddings');
          else { expect(failure).toBeUndefined(); expect(result).toHaveLength(1); }
        } else {
          expect(failure).toBeUndefined(); expect(Array.isArray(result)).toBe(false);
          if (!result || Array.isArray(result) || !('partial_failures' in result)) throw new Error('Expected fan-out result');
          expect(result.results).toHaveLength(fail ? 0 : 1);
          expect(result.partial_failures).toHaveLength(fail ? 1 : 0);
          if (fail) expect(result.partial_failures[0]).toMatchObject({ project: 'other' });
        }
      }));
    }
  }
});
