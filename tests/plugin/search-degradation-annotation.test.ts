/**
 * Tests — CP-stm-079 C-B1 / T-B1b: how an agent learns that semantic search is degraded.
 *
 * Authored: Assistant-Sonnet 2026-10-08T22:58-05:00.
 * Edited by: Partner-Opus 2026-10-24T01:00-05:00 - CP-stm-099: sams_search pages add page, next_offset and search_ref to the first line; session_search (Part D) always answers with an object carrying page, next_offset and, when non-empty, the excerpt note, so the annotation is added in place and no longer wraps a bare array.
 *
 * With the system-prompt warning deleted, the only place an agent is told that semantic search is
 * degraded is the additive `semantic_unavailable` key on the results of the three search tools.
 * CP-stm-079 C-B1 gives that key two sources and a third carrier:
 *
 *   - the realm condition (CP-062 §6.12), as before;
 *   - a provider's own local composition refusal (`provider.localUnavailable`), which belongs to
 *     one initialization and must never touch the realm's health;
 *   - `session_search`, whose result is an array, so a degraded result becomes
 *     `{ results, semantic_unavailable }` and the no-index notice object simply gains the key.
 *
 * The annotation function is module-private and the contract is about result SHAPES, so every
 * arm here executes the real tool handlers through `createOpenCodeTools`. Nothing is read from
 * source text. No real embeddings are involved: the providers are the mock, the local refusal
 * (`LocalUnavailableEmbeddingProvider`), the realm-owning refusal (`UnavailableEmbeddingProvider`)
 * and `null`.
 *
 * Rows covered: V-15 (`sams_search`, `file_search`), V-16 (`session_search`), T-B1b, and the
 * T-A1 conflict arm at the tool boundary (annotation present, realm untouched, other directories
 * unaffected).
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/plugin/search-degradation-annotation.test.ts
 * Raw `bun test` fails closed.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import type { ToolRegistrationDeps } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { STALE_SESSION_WARNING, createLivenessState } from '../../src/plugin/liveness.js';
import type { SessionPipelineState } from '../../src/plugin/liveness.js';
import {
  LocalUnavailableEmbeddingProvider,
  UnavailableEmbeddingProvider,
  refusedEmbeddingProviderPair,
} from '../../src/write/embedding.js';
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider } from '../fixtures/cp106-vectors.js';
import type { EmbeddingProvider } from '../../src/write/embedding.js';
import { AvailabilitySeam, BrokerRealmMirror, CORE_REALM_HOOKS } from '../../src/embedding/broker/availability.js';
import { createRetryableBrokerProviders } from '../../src/embedding/broker/provider.js';
import { linuxStartupDetail } from '../../src/embedding/broker/custody-backend.js';
import {
  clearUnavailable,
  enterUnavailable,
  getEmbeddingAvailability,
  getSemanticUnavailableInfo,
  resetEmbeddingHealthForTests,
} from '../../src/core/embedding-health.js';
import type { EmbeddingUnavailableReason } from '../../src/types.js';
import { createTestDb as createBareTestDb, seedProjectMeta, seedEntries, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import {
  createOpenCodeTestDb,
  seedOpenCodeData,
  PROJECT_PATHS,
  SESSION_IDS,
  certifyTestSessions,
} from '../session/session-test-helpers.js';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema, applyVecSchema } from '../../src/core/schema.js';
import { runMigrations } from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

// ─── Harness ─────────────────────────────────────────────────

type Tools = ReturnType<typeof createOpenCodeTools>;
type ToolName = 'sams_search' | 'file_search' | 'session_search';

const CTX = {
  sessionID: 'ses_cp079_b1b',
  messageID: 'msg_cp079_b1b',
  agent: 'test-agent',
  directory: PROJECT_PATHS.MAIN,
  worktree: PROJECT_PATHS.MAIN,
  abort: new AbortController().signal,
  metadata: () => {},
  ask: async () => {},
};

/** One call per tool, each with a real, non-empty answer where the fixture can give one. */
const CALLS: ReadonlyArray<{ tool: ToolName; args: Record<string, unknown> }> = [
  { tool: 'sams_search', args: { query: 'deposition' } },
  { tool: 'file_search', args: { query: 'authentication' } },
  { tool: 'session_search', args: { query: 'authentication' } },
];

const REALM_REASONS: readonly EmbeddingUnavailableReason[] = [
  'terminal_device_loss',
  'ownership_stall',
  'broker_unavailable',
  'broker_composition_refused',
  'broker_cannot_start',
];

const LOCAL_REFUSAL = { reason: 'broker_composition_refused', scope: 'local_project' };
const NOTICE_TEXT = 'No indexed content found for session ses_never_indexed. The session may exist but its content has not been indexed yet.';
const WORDS_ONLY_NOTE = 'Meaning search is unavailable in this window; these results do not establish that paraphrases are absent. Words-only searches can miss paraphrases. Try specific terms, titles or IDs, or search again after meaning search returns, before concluding something is absent.';

function createTestDb() {
  const created = createBareTestDb();
  expect(runMigrations(created.db).success).toBe(true);
  return created;
}
function degradedPage<T extends object>(page: T, semantic_unavailable: unknown) {
  return { ...page, semantic_unavailable, note: [(page as { note?: string }).note, WORDS_ONLY_NOTE].filter(Boolean).join(' ') };
}

/** Two indexed session messages, so `session_search` has a real array to return. */
function seedSessionIndex(db: Database): void {
  const rows = [
    { id: 1, session: SESSION_IDS.S1, index: 0, role: 'user', content: 'how do I implement authentication with JWT tokens' },
    { id: 2, session: SESSION_IDS.S1, index: 1, role: 'assistant', content: 'implement authentication using a JWT middleware' },
  ];
  for (const row of rows) {
    db.query(`
      INSERT INTO session_message_embeddings
        (id, session_id, message_index, chunk_index, role, content_hash, content_preview, embedding_status)
      VALUES (?, ?, ?, 0, ?, ?, ?, 'skipped')
    `).run(row.id, row.session, row.index, row.role, `hash_${row.id}`, row.content);
    db.query(`
      INSERT INTO session_content_fts (rowid, session_id, message_id, chunk_index, content)
      VALUES (?, ?, ?, 0, ?)
    `).run(row.id, row.session, row.index, row.content);
  }
  certifyTestSessions(db, [SESSION_IDS.S1]); // CP-stm-094 E: an own session
}

interface Rig { tools: Tools; close(): void }

/** One directory's tools, built the way `tools.test.ts` builds them, over the given provider. */
function buildRig(provider: EmbeddingProvider | null, sessionPipeline?: SessionPipelineState): Rig {
  const { db } = createTestDb();
  seedProjectMeta(db, 'test-project');
  db.exec("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'test-uuid-001')");
  seedEntries(db, GOLDEN_ENTRIES);
  seedSessionIndex(db);

  const sessionDb = createOpenCodeTestDb();
  seedOpenCodeData(sessionDb);

  const deps: ToolRegistrationDeps = {
    db,
    readDb: db,
    embeddingProvider: provider,
    sessionManager: new SessionManager(),
    federationDb: null,
    projectPath: PROJECT_PATHS.MAIN,
    sessionDb,
    resolvedConfig: CONFIG_DEFAULTS,
    ...(sessionPipeline === undefined ? {} : { sessionPipeline }),
  };
  return {
    tools: createOpenCodeTools(deps),
    close: () => { cleanupDb(db); sessionDb.close(); },
  };
}

const rigs: Rig[] = [];

/** A rig that `afterEach` closes. */
function rig(provider: EmbeddingProvider | null, sessionPipeline?: SessionPipelineState): Rig {
  const built = buildRig(provider, sessionPipeline);
  rigs.push(built);
  return built;
}

async function run(tools: Tools, tool: ToolName, args: Record<string, unknown>): Promise<any> {
  return JSON.parse(await tools[tool]!.execute(args as never, CTX as never));
}

async function runAll(tools: Tools): Promise<Record<ToolName, any>> {
  const out = {} as Record<ToolName, any>;
  for (const { tool, args } of CALLS) out[tool] = await run(tools, tool, args);
  return out;
}

/** The key under test. Since CP-stm-099 Part D every tool answers with an object; the key is absent when healthy. */
function annotationOf(payload: any): unknown {
  return payload !== null && typeof payload === 'object' ? payload.semantic_unavailable : undefined;
}

/** The result list of any of the three shapes: object with `results`, bare array, or wrapper. */
function resultsOf(payload: any): any[] {
  return Array.isArray(payload) ? payload : payload.results;
}

/**
 * What must not change when only the annotation is added. `sams_search` result rows carry scores
 * that the tool's own retrieval logging nudges between calls, so those compare by identity and
 * count; the other two compare whole.
 */
function stableView(tool: ToolName, payload: any): unknown {
  if (tool === 'sams_search') {
    return { ids: resultsOf(payload).map((r: any) => r.entry_id).sort(), total: payload.total_matches };
  }
  if (tool === 'file_search') {
    // CP-stm-106 adds a separately asserted words-only note; the underlying answer stays exact.
    const { semantic_unavailable: _annotation, note: _note, ...rest } = payload;
    return rest;
  }
  return resultsOf(payload);
}

function info(reason: string) {
  return { reason, scope: 'local_project' as const, ...(reason === 'terminal_device_loss' ? {
    gpu: { state: 'needs_attention' },
    setup_action: 'Replace the affected OpenCode process; this in-process fault does not recover automatically.',
  } : {}) };
}

beforeEach(() => {
  resetEmbeddingHealthForTests();
});

afterEach(() => {
  for (const built of rigs.splice(0)) built.close();
  resetEmbeddingHealthForTests();
});

// ─── Healthy shapes ──────────────────────────────────────────

describe('T-B1b healthy realm and provider — nothing is added and no shape changes', () => {
  test('the three tools return objects without the key; session_search carries its page members (CP-stm-099 Part D)', async () => {
    const { tools } = rig(new MockEmbeddingProvider());
    const seen = await runAll(tools);

    for (const tool of ['sams_search', 'file_search'] as const) {
      expect({ tool, error: seen[tool].error }).toEqual({ tool, error: undefined });
      expect({ tool, results: Array.isArray(seen[tool].results) }).toEqual({ tool, results: true });
      expect({ tool, annotated: 'semantic_unavailable' in seen[tool] }).toEqual({ tool, annotated: false });
    }
    // Non-vacuity: the search tool really answered, so "no key" is not "no answer".
    expect(seen.sams_search.results.length).toBeGreaterThan(0);

    // CP-stm-099 Part D: an object with page members and the excerpt note, non-empty, without the key.
    expect(Array.isArray(seen.session_search)).toBe(false);
    expect(Object.keys(seen.session_search).sort()).toEqual(['next_offset', 'note', 'page', 'results']);
    expect(seen.session_search.results.length).toBeGreaterThan(0);
  });

  test('the no-index notice object has exactly its two pre-existing keys', async () => {
    const { tools } = rig(new MockEmbeddingProvider());
    const notice = await run(tools, 'session_search', { query: 'authentication', session_id: 'ses_never_indexed' });
    expect(Object.keys(notice).sort()).toEqual(['next_offset', 'notice', 'page', 'results']); // CP-stm-099 page members
    expect(notice.results).toEqual([]);
    expect(notice.notice).toBe(NOTICE_TEXT);
  });
});

// ─── Realm source ────────────────────────────────────────────

describe('V-15 / V-16 realm condition — all three tools carry exactly { reason, scope }', () => {
  for (const reason of REALM_REASONS) {
    test(`${reason}: annotated on every tool, and nothing else about the answer changes`, async () => {
      const { tools } = rig(new MockEmbeddingProvider());
      const healthy = await runAll(tools);

      enterUnavailable(reason, 7, 3);
      expect(getEmbeddingAvailability().available).toBe(false); // the witness: the condition is up
      const degraded = await runAll(tools);

      for (const { tool } of CALLS) {
        expect({ tool, healthy: annotationOf(healthy[tool]) }).toEqual({ tool, healthy: undefined });
        expect({ tool, degraded: annotationOf(degraded[tool]) }).toEqual({ tool, degraded: info(reason) });
        expect({ tool, view: stableView(tool, degraded[tool]) }).toEqual({ tool, view: stableView(tool, healthy[tool]) });
        expect(degraded[tool].note).toContain(WORDS_ONLY_NOTE);
      }
      // Every tool gains the key in place (CP-stm-099 Part D: session_search is an object too).
      expect(Array.isArray(healthy.session_search)).toBe(false);
      expect(Object.keys(degraded.session_search).sort()).toEqual(['next_offset', 'note', 'page', 'results', 'semantic_unavailable']);
      expect(Array.isArray(degraded.sams_search.results)).toBe(true);
      expect(Array.isArray(degraded.file_search.results)).toBe(true);
    });
  }

  test('the annotation follows the condition, not the result count or the execution path', async () => {
    const { tools } = rig(new MockEmbeddingProvider());
    const probes: Array<{ label: string; tool: ToolName; args: Record<string, unknown>; nonEmpty: boolean }> = [
      { label: 'sams_search with a query (embeds)', tool: 'sams_search', args: { query: 'deposition' }, nonEmpty: true },
      { label: 'sams_search metadata filter (no embedding call)', tool: 'sams_search', args: { type: 'constraint' }, nonEmpty: true },
      { label: 'sams_search empty result', tool: 'sams_search', args: { type: 'constraint', section: 'zz-no-such-section' }, nonEmpty: false },
      { label: 'file_search, nothing indexed', tool: 'file_search', args: { query: 'authentication' }, nonEmpty: false },
      { label: 'session_search with hits', tool: 'session_search', args: { query: 'authentication' }, nonEmpty: true },
      { label: 'session_search without hits', tool: 'session_search', args: { query: 'zzqxjnomatch' }, nonEmpty: false },
    ];

    const observe = async (): Promise<Array<{ label: string; hasResults: boolean; annotation: unknown; error: unknown }>> => {
      const rows = [];
      for (const probe of probes) {
        const payload = await run(tools, probe.tool, probe.args);
        rows.push({
          label: probe.label,
          hasResults: resultsOf(payload).length > 0,
          annotation: annotationOf(payload),
          error: payload.error,
        });
      }
      return rows;
    };

    const healthy = await observe();
    enterUnavailable('broker_unavailable', 7, 3);
    const degraded = await observe();

    // Non-vacuity: the probes really do span empty and non-empty answers, in both states.
    expect(healthy.map(r => ({ label: r.label, hasResults: r.hasResults })))
      .toEqual(probes.map(p => ({ label: p.label, hasResults: p.nonEmpty })));
    expect(degraded.map(r => ({ label: r.label, hasResults: r.hasResults })))
      .toEqual(probes.map(p => ({ label: p.label, hasResults: p.nonEmpty })));

    expect(healthy.map(r => ({ label: r.label, annotation: r.annotation, error: r.error })))
      .toEqual(probes.map(p => ({ label: p.label, annotation: undefined, error: undefined })));
    expect(degraded.map(r => ({ label: r.label, annotation: r.annotation, error: r.error })))
      .toEqual(probes.map(p => ({ label: p.label, annotation: info('broker_unavailable'), error: undefined })));
  });
});

// ─── session_search shapes ───────────────────────────────────

describe('V-16 / T-B1b session_search', () => {
  test('a degraded answer gains the key in place, empty or not; the notice object gains the key (CP-stm-099: always an object)', async () => {
    const { tools } = rig(new MockEmbeddingProvider());
    const noticeArgs = { query: 'authentication', session_id: 'ses_never_indexed' };

    const healthyArray = await run(tools, 'session_search', { query: 'authentication' });
    const healthyEmpty = await run(tools, 'session_search', { query: 'zzqxjnomatch' });
    expect(healthyArray.results.length).toBeGreaterThan(0);
    expect(healthyEmpty).toEqual({ page: 'no matching results', next_offset: null, results: [] });

    enterUnavailable('ownership_stall', 7, 3);
    const stall = info('ownership_stall');

    const degradedArray = await run(tools, 'session_search', { query: 'authentication' });
    expect(degradedArray).toEqual(degradedPage(healthyArray, stall));

    // An empty answer gains the key too: it follows the condition, not the count.
    expect(await run(tools, 'session_search', { query: 'zzqxjnomatch' }))
      .toEqual(degradedPage({ page: 'no matching results', next_offset: null, results: [] }, stall));

    // The notice case keeps its object shape and gains the key beside `notice`, not nested.
    expect(await run(tools, 'session_search', noticeArgs))
      .toEqual(degradedPage({ results: [], notice: NOTICE_TEXT, page: 'no matching results', next_offset: null }, stall));
  });

  test('annotateStale stays the outermost wrapper, with the annotation inside its data', async () => {
    const suspected: SessionPipelineState = { ...createLivenessState(), status: 'v2-suspected', tripped: true };
    const plain = rig(new MockEmbeddingProvider());
    const stale = rig(new MockEmbeddingProvider(), suspected);
    const live = rig(new MockEmbeddingProvider(), createLivenessState());
    const noticeArgs = { query: 'authentication', session_id: 'ses_never_indexed' };
    const envelope = (data: unknown) => ({ warning: STALE_SESSION_WARNING, stale_session_pipeline: true, data });

    const plainArray = await run(plain.tools, 'session_search', { query: 'authentication' });
    expect(plainArray.results.length).toBeGreaterThan(0);
    expect(plainArray.note).toBe("content_excerpt is the part of the matched chunk holding the query's words, or the chunk's start if none (… marks a cut, not message text).");

    // Healthy realm: only the envelope, around the untouched array.
    expect(await run(stale.tools, 'session_search', { query: 'authentication' })).toEqual(envelope(plainArray));
    // A v1-live pipeline adds no envelope at all.
    expect(await run(live.tools, 'session_search', { query: 'authentication' })).toEqual(plainArray);

    // Degraded realm: the envelope is still outermost; the annotation sits inside `data`.
    enterUnavailable('broker_unavailable', 7, 3);
    const unavailable = info('broker_unavailable');
    const wrapped = await run(stale.tools, 'session_search', { query: 'authentication' });
    expect(wrapped).toEqual(envelope(degradedPage(plainArray, unavailable)));
    expect(Object.keys(wrapped).sort()).toEqual(['data', 'stale_session_pipeline', 'warning']);
    expect('semantic_unavailable' in wrapped).toBe(false);

    expect(await run(stale.tools, 'session_search', noticeArgs))
      .toEqual(envelope(degradedPage({ results: [], notice: NOTICE_TEXT, page: 'no matching results', next_offset: null }, unavailable)));
    // The v1-live pipeline, degraded: annotation only, no envelope.
    expect(await run(live.tools, 'session_search', { query: 'authentication' }))
      .toEqual(degradedPage(plainArray, unavailable));
  });
});

// ─── Local composition refusal (the T-A1 conflict arm) ───────

describe('T-A1 conflict arm — a conflicting initialization reports locally and touches nothing shared', () => {
  test('3872 pre-slot detail and later conflict survive all three tool outputs without poisoning another project', async () => {
    const detail=linuxStartupDetail('linux_runtime_directory_unavailable',true);
    let conflict=false;
    const pair=createRetryableBrokerProviders({modelId:'test',dimensions:768,initialDetail:detail,
      compose:()=>conflict?{kind:'conflict'}:{kind:'retry',detail}});
    const local=rig(pair.foreground), other=rig(new MockEmbeddingProvider());
    const failed=await runAll(local.tools);
    for(const {tool} of CALLS) expect(annotationOf(failed[tool])).toEqual({reason:'broker_unavailable',scope:'local_project',startup_detail:detail});
    for(const {tool} of CALLS) expect(annotationOf((await runAll(other.tools))[tool])).toBeUndefined();
    conflict=true;
    expect(await pair.foreground.embedQuery('qualify to incompatible slot')).toBeNull();
    const refused=await runAll(local.tools);
    for(const {tool} of CALLS) expect(annotationOf(refused[tool])).toEqual(LOCAL_REFUSAL);
    expect(getEmbeddingAvailability()).toEqual({available:true});
  });
  test('all three tools carry the local reason while the realm stays healthy', async () => {
    const local = new LocalUnavailableEmbeddingProvider();
    const { tools } = rig(local);
    expect(getEmbeddingAvailability()).toEqual({ available: true });
    expect(getSemanticUnavailableInfo()).toBeUndefined();

    const seen = await runAll(tools);
    for (const { tool } of CALLS) {
      // toEqual pins the exact key set: the provider's `detail` does not leak into the metadata.
      expect({ tool, annotation: annotationOf(seen[tool]) }).toEqual({ tool, annotation: LOCAL_REFUSAL });
    }
    expect(Array.isArray(seen.sams_search.results)).toBe(true);
    expect(Array.isArray(seen.file_search.results)).toBe(true);
    expect(Object.keys(seen.session_search).sort()).toEqual(['next_offset', 'note', 'page', 'results', 'semantic_unavailable']);

    // The refused provider's own embedding failures raise and clear nothing in the realm.
    expect(await local.embedQuery('q')).toBeNull();
    expect(await local.embedDocument('d')).toBeNull();
    expect(await local.embedDocumentBatch(['a', 'b'])).toEqual([null, null]);
    expect(getEmbeddingAvailability()).toEqual({ available: true });
    expect(getSemanticUnavailableInfo()).toBeUndefined();
  });

  test('the annotation is a property of the provider, so it also appears on a call that never embeds', async () => {
    const { tools } = rig(new LocalUnavailableEmbeddingProvider());
    const metadataOnly = await run(tools, 'sams_search', { type: 'constraint' });
    expect(metadataOnly.results.length).toBeGreaterThan(0);
    expect(annotationOf(metadataOnly)).toEqual(LOCAL_REFUSAL);
  });

  test('it is local: another directory\'s tools in the same process are not annotated, in either order', async () => {
    const conflicted = rig(new LocalUnavailableEmbeddingProvider());
    const other = rig(new MockEmbeddingProvider());

    const before = await runAll(other.tools);
    const conflictedSeen = await runAll(conflicted.tools);
    const after = await runAll(other.tools);

    for (const { tool } of CALLS) {
      expect({ tool, conflicted: annotationOf(conflictedSeen[tool]) }).toEqual({ tool, conflicted: LOCAL_REFUSAL });
      expect({ tool, before: annotationOf(before[tool]) }).toEqual({ tool, before: undefined });
      expect({ tool, after: annotationOf(after[tool]) }).toEqual({ tool, after: undefined });
    }
    expect(Array.isArray(before.session_search.results)).toBe(true);
    expect(Array.isArray(after.session_search.results)).toBe(true);
  });

  test('a raised realm condition takes precedence, and the local reason returns when it clears', async () => {
    const { tools } = rig(new LocalUnavailableEmbeddingProvider());

    enterUnavailable('ownership_stall', 7, 3);
    const during = await runAll(tools);
    for (const { tool } of CALLS) {
      expect({ tool, annotation: annotationOf(during[tool]) }).toEqual({ tool, annotation: info('ownership_stall') });
    }

    expect(clearUnavailable(7, 3)).toBe(true);
    const after = await runAll(tools);
    for (const { tool } of CALLS) {
      expect({ tool, annotation: annotationOf(after[tool]) }).toEqual({ tool, annotation: LOCAL_REFUSAL });
    }
  });

  test('a refused composition and a conflicting initialization use different words, and only the refusal changes realm health', async () => {
    // CP-stm-092 P7: the refusal path is the factory's own refusal branch, so it carries the
    // typed cause from construction and enters `broker_cannot_start`; the local conflict keeps
    // `broker_composition_refused`, whose "replace the process" ending is true only for it.
    const refused = refusedEmbeddingProviderPair('unsupported_platform').foreground;
    const conflicting = new LocalUnavailableEmbeddingProvider();

    expect('localUnavailable' in refused).toBe(false);
    expect(refused.startRefusal).toEqual({ reason: 'broker_cannot_start', cause: 'unsupported_platform' });
    expect(conflicting.localUnavailable).toEqual({ reason: 'broker_composition_refused', detail: 'realm_composition_conflict' });
    expect((conflicting as EmbeddingProvider).startRefusal).toBeUndefined();

    // The conflict first: its failed call changes nothing, and its tools speak locally.
    expect(await conflicting.embedQuery('q')).toBeNull();
    expect(getEmbeddingAvailability()).toEqual({ available: true });
    const viaConflict = await run(rig(conflicting).tools, 'sams_search', { type: 'constraint' });
    expect(annotationOf(viaConflict)).toEqual(LOCAL_REFUSAL);

    // The refusal BEFORE any embed: the realm is still healthy, and search already reports
    // `broker_cannot_start` from the provider's construction-time cause (G7).
    expect(getEmbeddingAvailability()).toEqual({ available: true });
    const beforeEmbed = await runAll(rig(refused).tools);
    for (const { tool } of CALLS) {
      expect({ tool, annotation: annotationOf(beforeEmbed[tool]) }).toEqual({ tool, annotation: info('broker_cannot_start') });
    }

    // Its first failed call raises the realm condition under the new reason.
    expect(await refused.embedQuery('q')).toBeNull();
    const raised = getEmbeddingAvailability();
    expect(raised.available).toBe(false);
    expect(raised.available === false && raised.reason).toBe('broker_cannot_start');
    const viaRefusal = await run(rig(refused).tools, 'sams_search', { type: 'constraint' });
    expect(annotationOf(viaRefusal)).toEqual(info('broker_cannot_start'));
    expect(annotationOf(viaRefusal)).not.toEqual(annotationOf(viaConflict));
  });

  test('a directly constructed refused provider without a cause still raises the realm reason its mirror names', async () => {
    // Callers that build the parts themselves (as earlier revisions of this arm did) keep the
    // mirror reason they pass; no start refusal is invented for them.
    const seam = new AvailabilitySeam();
    new BrokerRealmMirror(seam, CORE_REALM_HOOKS, 'broker_composition_refused');
    const refused = new UnavailableEmbeddingProvider(seam);
    expect(refused.startRefusal).toBeUndefined();
    expect(await refused.embedQuery('q')).toBeNull();
    const raised = getEmbeddingAvailability();
    expect(raised.available === false && raised.reason).toBe('broker_composition_refused');
  });
});

// ─── A null provider ─────────────────────────────────────────

describe('a null embedding provider (a valid ToolRegistrationDeps value)', () => {
  test('does not turn a healthy search into an error, and adds no key', async () => {
    const { tools } = rig(null);
    const seen = await runAll(tools);
    for (const { tool } of CALLS) {
      expect({ tool, error: seen[tool].error }).toEqual({ tool, error: undefined });
      expect({ tool, annotation: annotationOf(seen[tool]) }).toEqual({ tool, annotation: undefined });
    }
    expect(Array.isArray(seen.session_search.results)).toBe(true);
  });

  test('still carries the realm condition when it is raised', async () => {
    const { tools } = rig(null);
    enterUnavailable('broker_unavailable', 7, 3);
    const seen = await runAll(tools);
    for (const { tool } of CALLS) {
      expect({ tool, error: seen[tool].error }).toEqual({ tool, error: undefined });
      expect({ tool, annotation: annotationOf(seen[tool]) }).toEqual({ tool, annotation: info('broker_unavailable') });
    }
  });
});

// Edited by: Assistant-Sonnet 2026-10-09T23:36-05:00 - CP-stm-080 integration-preservation arms, authored for Partner-GPT.
describe('CP-stm-080 Phase 1: annotation on query-path empties and federated results', () => {
  const REMOTE_ID = 'remote-uuid-002';
  const STOP_WORDS_ONLY = 'the and or but in on at to for of';
  const NO_MATCH = 'zzqxjnomatch';
  function federatedRig(provider: EmbeddingProvider | null): Rig {
    const { db } = createTestDb();
    seedProjectMeta(db, 'test-project');
    db.exec("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_uuid', 'test-uuid-001')");
    seedEntries(db, GOLDEN_ENTRIES);
    const remoteDir = createIsolatedTestDir('degradation-remote-');
    const fedDir = createIsolatedTestDir('degradation-fed-');
    mkdirSync(join(remoteDir, '.state'), { recursive: true });
    const remote = new Database(join(remoteDir, '.state', 'sams.db'), { create: true });
    remote.exec('PRAGMA journal_mode = WAL');
    remote.exec('PRAGMA foreign_keys = ON');
    applySchema(remote);
    expect(runMigrations(remote).success).toBe(true);
    expect(loadExtensions(remote).vecLoaded).toBe(true); applyVecSchema(remote);
    remote.prepare(`
      INSERT INTO state_entries (
        entry_id, type, title, content, confidence, epistemic_status, foundational, actor_type,
        storage_strength, injection_priority, access_count, created_at, modified_at
      ) VALUES (?, 'observation', ?, ?, 0.8, 'asserted', 0, 'agent', 1.0, 'SEARCH_AVAILABLE', 0, datetime('now'), datetime('now'))
    `).run(`${REMOTE_ID}:1`, 'Deposition notes', 'Remote deposition preparation notes.');
    const federation = openFederation(fedDir);
    registerProject(federation, REMOTE_ID, remoteDir, 'remote-project');
    const built: Rig = {
      tools: createOpenCodeTools({
        db, readDb: db, embeddingProvider: provider, sessionManager: new SessionManager(),
        federationDb: federation, projectPath: PROJECT_PATHS.MAIN, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
      }),
      close: () => {
        cleanupDb(db);
        try { remote.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
        remote.close();
        federation.close();
        for (const dir of [remoteDir, fedDir]) {
          try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      },
    };
    rigs.push(built);
    return built;
  }
  const CALLS_UNDER_TEST: ReadonlyArray<{ label: string; args: Record<string, unknown>; empty: boolean; merged: boolean }> = [
    { label: 'stop words only', args: { query: STOP_WORDS_ONLY }, empty: true, merged: false },
    { label: 'no match', args: { query: NO_MATCH }, empty: true, merged: false },
    { label: 'federated, no match anywhere', args: { query: NO_MATCH, cross_project: true }, empty: true, merged: false },
    { label: 'federated, local and remote hits', args: { query: 'deposition', cross_project: true, max_results: 20 }, empty: false, merged: true },
  ];
  const SOURCES = [
    {
      label: 'realm condition (CP-062)', provider: (): EmbeddingProvider => new MockEmbeddingProvider(),
      raise: (): void => { enterUnavailable('broker_unavailable', 7, 3); }, expected: info('broker_unavailable'),
    },
    {
      label: 'local composition refusal (CP-stm-079)', provider: (): EmbeddingProvider => new LocalUnavailableEmbeddingProvider(),
      raise: (): void => {}, expected: LOCAL_REFUSAL,
    },
  ];
  const idsOf = (payload: any): string[] => payload.results.map((row: { entry_id: string }) => row.entry_id).sort();
  const homesOf = (payload: any): string[] => [...new Set<string>(payload.results.map((row: { project_id: string }) => row.project_id))].sort();
  for (const source of SOURCES) {
    test(`${source.label}: empties and merged results keep the annotation and carry no other new key`, async () => {
      const healthyTools = federatedRig(new MockEmbeddingProvider()).tools;
      const degradedTools = federatedRig(source.provider()).tools;
      const healthy: any[] = [];
      for (const call of CALLS_UNDER_TEST) healthy.push(await run(healthyTools, 'sams_search', call.args));
      source.raise();
      const degraded: any[] = [];
      for (const call of CALLS_UNDER_TEST) degraded.push(await run(degradedTools, 'sams_search', call.args));
      CALLS_UNDER_TEST.forEach((call, index) => {
        const label = call.label;
        for (const payload of [healthy[index], degraded[index]]) {
          expect({ label, empty: payload.results.length === 0 }).toEqual({ label, empty: call.empty });
          if (call.merged) expect({ label, homes: homesOf(payload) }).toEqual({ label, homes: [REMOTE_ID, 'test-project'] });
        }
        const scopeKeys = call.args.cross_project ? ['sources'] : [];
        // CP-stm-099 Part A: every page also carries page, next_offset and search_ref (and note when a row is partial;
        // these fixtures are small, so none is). The annotation is still the only key degradation adds.
        const pageKeys = ['next_offset', 'page', 'results', 'search_ref'];
        expect({ label, keys: Object.keys(healthy[index]).sort() }).toEqual({ label, keys: [...pageKeys, ...scopeKeys, 'total_matches'].sort() });
        expect({ label, keys: Object.keys(degraded[index]).sort() })
          .toEqual({ label, keys: [...pageKeys, 'note', 'semantic_unavailable', ...scopeKeys, 'total_matches'].sort() });
        expect(degraded[index].note).toBe(WORDS_ONLY_NOTE);
        if (call.args.cross_project) for (const payload of [healthy[index], degraded[index]]) {
          expect(payload.sources.mode).toBe('all');
          expect(payload.sources.searched.map((record: {project_id: string}) => record.project_id)).toEqual(['test-project', REMOTE_ID]);
        }
        expect({ label, annotation: degraded[index].semantic_unavailable }).toEqual({ label, annotation: source.expected });
        expect({ label, ids: idsOf(degraded[index]) }).toEqual({ label, ids: idsOf(healthy[index]) });
      });
    });
  }
});
