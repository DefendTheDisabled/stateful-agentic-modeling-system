/** CP-stm-108 for CP-stm-113's A2 file_search regime (session 3, ISC 14122): after a files switch the record names the
 * request's query space, the family each switched home was read from, and why the call fell back when the 8B was tried
 * and not used (the existing categorical codes, so cold-start fallbacks are countable). Unswitched calls keep today's
 * record byte for byte. Fake providers throughout (no GPU). */
import { afterEach, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import * as files from '../../src/files/search.js';
import { executeFileSearchAsync, type FileRequestSpace } from '../../src/files/search.js';
import { fileSearchRegime } from '../../src/plugin/file-search-regime.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { initialiseFileSourceReadiness } from '../../src/files/source-state.js';
import { prepareDocumentForSpace } from '../../src/embedding/text-preparation.js';
import { QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import type { ReaderSpaceResolver } from '../../src/embedding/space-readers.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import type { EmbeddingProvider, FileSearchOutput, FileSearchParams, SessionContext } from '../../src/types.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import { seedReadyFiles } from '../fixtures/cp106-writer-fixture.js';
import { attestTestVectors, attributeTestProvider } from '../fixtures/cp106-vectors.js';
import { arrange, fake8b, fakeVector, migratedDb, resolverFor, set8b } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } } });

const UUID = 'c1080000-0000-4000-8000-0000000000a2';
const TEXTS = ['quasar orchard alpha notes', 'nebula garden beta notes', 'comet field gamma notes'];
const LOCAL: FileSearchParams = { query: 'quasar' };
const SCOPED: FileSearchParams = { query: 'quasar', project_ids: [], cross_project: true }; // the multi-project path, home only
const unit768 = (axis: number) => { const v = new Float32Array(768); v[axis] = 1; return v; };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Three ready file chunks with attested nomic vectors (chunk i on axis i); the home's project UUID is UUID. */
function project() {
  const db = migratedDb(); opened.push(db);
  seedProjectMeta(db, 'cp108-regime');
  db.query("INSERT INTO project_meta(key,value) VALUES('project_uuid',?)").run(UUID);
  const ids = seedReadyFiles(db, TEXTS);
  ids.forEach((id, axis) => db.query('INSERT INTO vec_project_files(rowid,chunk_embedding) VALUES (?,?)').run(id, unit768(axis)));
  attestTestVectors(db, 'vec_project_files', ids);
  return { db, ids };
}
/** Files consumer switched to the 8B (nomic retained), the 8B family filled by the fake producer. */
async function switched() {
  const p = project();
  arrange(p.db, 'files', 'active');
  const producer = fake8b();
  await drainSpaceFamilies(p.db, producer, { owner: 't', resolver: resolverFor(producer) });
  return p;
}
const purgeNomic = (db: Database) =>
  db.query("UPDATE vector_consumers SET retained_table=NULL, retained_space=NULL, retained_at=NULL WHERE consumer='files'").run();
function nomicQuery(axis: number) {
  const provider = attributeTestProvider({ dimensions: 768, modelId: 'fixture', calls: 0,
    embedQuery: async () => { provider.calls++; return unit768(axis); }, embedDocument: async () => unit768(axis) }) as EmbeddingProvider & { calls: number };
  return provider;
}
/** 8B query provider answering with the stored document vector of `text`, or a cold-start timeout miss. */
function q8Query(text: string | null) {
  return Object.assign(fake8b(), { embedQueryAttributed: async () => text === null
    ? { vector: null, binding: null, attribution: null, miss: 'timeout' as const }
    : { vector: fakeVector(prepareDocumentForSpace(text, 'tq1')), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION } });
}
const outage: ReaderSpaceResolver = () => ({ provider: null, reason: 'gpu_recovering' });
async function search(db: Database, resolver?: ReaderSpaceResolver, params = LOCAL) {
  let request: FileRequestSpace | undefined;
  // The home context as the tools build it (readProjectMeta), so the scoped path's searched IDs name this home.
  const projectId = db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='project_id'").get()!.value;
  const out = await executeFileSearchAsync(db, params, nomicQuery(2), { project_id: projectId, project_uuid: UUID }, null, undefined,
    resolver, reported => { request = reported; });
  return { out, request, regime: fileSearchRegime(db, null, UUID, out, request) as any };
}

test('unswitched (and a home whose 8B family is only filling): the regime is byte-identical with or without the request', async () => {
  const plain = project().db, filling = project().db;
  arrange(filling, 'files', 'target');
  const digests: string[] = [];
  for (const [db, params] of [[plain, LOCAL], [plain, SCOPED], [filling, LOCAL]] as const) {
    const { out, request } = await search(db, undefined, params);
    const withRequest = fileSearchRegime(db, null, UUID, out, request);
    expect(JSON.stringify(withRequest)).toBe(JSON.stringify(fileSearchRegime(db, null, UUID, out)));
    expect('request' in withRequest).toBe(false);
    expect((withRequest.projects as any[]).some(p => 'read' in p)).toBe(false);
    digests.push(digest(withRequest));
  }
  console.log(`CP108-REGIME-DIGEST unswitched ${digests.join(' ')}`);
});

test('unswitched calls report the nomic request with no fallback (the regime ignores it)', async () => {
  for (const params of [LOCAL, SCOPED]) expect((await search(project().db, undefined, params)).request).toEqual({ space: 'nomic' });
});

test('switched, 8B serving: request qwen3-8b, no fallback; the home was read from its 8B family (both paths)', async () => {
  for (const params of [LOCAL, SCOPED]) {
    const { db, ids } = await switched();
    const text = db.query<{ t: string }, [number]>('SELECT chunk_content AS t FROM project_files WHERE id=?').get(ids[1]!)!.t;
    const { regime } = await search(db, resolverFor(q8Query(text)), params);
    expect(regime.request).toEqual({ space: 'qwen3-8b' });
    expect(regime.projects).toHaveLength(1);
    expect(regime.projects[0].read).toEqual({ space: 'qwen3-8b', family: set8b('files').lead });
    // The legacy table's space records are kept under their own name (CP-stm-125 F); they are not the space read.
    expect(regime.projects[0].vec_project_files_space_records).toBeDefined();
    expect(regime.projects[0].embedding).toBeUndefined();
  }
});

test('switched, 8B outage or cold-start miss: the call fell to nomic, read from the retained family, with the reason', async () => {
  for (const [resolver, fallback] of [
    [outage, { to: 'nomic', reason: 'gpu_recovering' }],
    [resolverFor(q8Query(null)), { to: 'nomic', reason: 'query_embedding_missed', detail: 'timeout' }],
  ] as const) {
    for (const params of [LOCAL, SCOPED]) {
      const { regime, out } = await search((await switched()).db, resolver, params);
      expect(regime.request).toEqual({ space: 'nomic', fallback });
      expect(regime.projects[0].read).toEqual({ space: 'nomic', family: 'vec_project_files' });
      expect(out.meaning_skipped).toBeUndefined(); // the page itself is today's nomic page
    }
  }
});

test('nomic purged and the 8B down: the call fell to words; no family was read; the reason is the 8B outage', async () => {
  for (const params of [LOCAL, SCOPED]) {
    const { db } = await switched();
    purgeNomic(db);
    const { regime } = await search(db, outage, params);
    expect(regime.request).toEqual({ space: 'qwen3-8b', fallback: { to: 'words', reason: 'gpu_recovering' } });
    expect(regime.projects[0].read).toEqual({ space: 'qwen3-8b', family: null });
  }
});

// ─── The two tool wrappers pass the reported request into the A2 regime ──────────────────────────

function tools(db: Database) {
  initialiseFileSourceReadiness(db);
  const host = migratedDb(); opened.push(host);
  host.exec("CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT); INSERT INTO session VALUES('root',NULL),('child','root')");
  const ctx = { sessionID: 'child', messageID: 'message', agent: 'associate-opus', callID: 'host-call',
    directory: 'cp108', worktree: 'cp108', abort: new AbortController().signal, metadata() {}, async ask() {} };
  const native = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(),
    sessionDb: host, projectPath: 'cp108', federationDb: null, resolvedConfig: CONFIG_DEFAULTS });
  const bridge = createMCPTools({ db, readDb: db, embeddingProvider: null, sessionDb: host,
    sessionContext: { session_id: 'child' } as SessionContext, resolvedConfig: CONFIG_DEFAULTS }).find(t => t.name === 'file_search')!;
  return { ctx, native, bridge };
}
const RAW: FileSearchOutput = { results: [], total_matches: 0, truncated: false };
const lastRegime = (db: Database) => JSON.parse(db.query<{ p: string }, []>(
  'SELECT payload_json AS p FROM file_search_observations ORDER BY event_seq DESC LIMIT 1').get()!.p).regime;

for (const surface of ['native', 'mcp_bridge'] as const) {
  test(`${surface}: the wrapper records the reported request for a switched home, and today's regime for an unswitched one`, async () => {
    const reported: FileRequestSpace = { space: 'nomic', fallback: { to: 'nomic', reason: 'query_embedding_missed', detail: 'service_starting' } };
    const spy = spyOn(files, 'executeFileSearchAsync').mockImplementation(async (...args: unknown[]) => {
      (args[7] as ((r: FileRequestSpace) => void) | undefined)?.(reported);
      return RAW;
    });
    try {
      for (const kind of ['unswitched', 'switched'] as const) {
        const db = kind === 'switched' ? (await switched()).db : project().db;
        const { ctx, native, bridge } = tools(db);
        if (surface === 'native') await native.file_search.execute({ query: 'quasar' } as never, ctx as never);
        else await bridge.handler({ query: 'quasar' });
        const regime = lastRegime(db);
        if (kind === 'unswitched') {
          expect(JSON.stringify(regime)).toBe(JSON.stringify(fileSearchRegime(db, null, UUID, RAW)));
          console.log(`CP108-REGIME-DIGEST ${surface} unswitched ${digest(regime)}`);
        } else {
          expect(regime.request).toEqual(reported);
          expect(regime.projects[0].read).toEqual({ space: 'nomic', family: 'vec_project_files' });
        }
      }
    } finally { spy.mockRestore(); }
  });
}
