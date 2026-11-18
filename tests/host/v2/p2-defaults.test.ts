import { expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { initializeProjectDatabase } from '../../../src/core/migrations.js';
import { createOpenCodeTestDb, seedOpenCodeData, ensureSessionFTS, PROJECT_PATHS, SESSION_IDS } from '../../session/session-test-helpers.js';
import { createOpenCodeTools } from '../../../src/plugin/tools.js';
import { appendSearchObservation, producedTextFacts, resolveRootSession } from '../../../src/plugin/search-observations.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';

test('P2 v1 defaults: unchanged output, recursive SQL and thresholds without injected capabilities', async () => {
  const db = new Database(':memory:');
  const initialized = initializeProjectDatabase(db);
  if (!initialized.migrationResult.success) throw new Error(initialized.migrationResult.error);
  const meta = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries({ project_id: 'test-project', project_name: 'Test Project',
    project_uuid: 'c1070000-0000-4000-8000-000000000002', session_counter: '25', entry_sequence: '0',
    migration_status: 'adopted', hook_enabled: 'true', backup_change_counter: '0' })) meta.run(key, value);
  const sessionDb = createOpenCodeTestDb(); seedOpenCodeData(sessionDb);
  ensureSessionFTS(db);
  const sql: string[] = [];
  const originalHostQuery = sessionDb.query.bind(sessionDb), originalQuery = db.query.bind(db);
  const hostSpy = spyOn(sessionDb, 'query').mockImplementation(((query: string) => { sql.push(query); return originalHostQuery(query); }) as typeof sessionDb.query);
  const dbSpy = spyOn(db, 'query').mockImplementation(((query: string) => { sql.push(query); return originalQuery(query); }) as typeof db.query);
  try {
    const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
      projectPath: PROJECT_PATHS.MAIN, sessionDb, resolvedConfig: CONFIG_DEFAULTS });
    const ctx = { sessionID: SESSION_IDS.S1, messageID: 'msg_fixture', agent: 'build', directory: PROJECT_PATHS.MAIN,
      worktree: PROJECT_PATHS.MAIN, abort: new AbortController().signal, metadata() {}, ask: async () => {} };
    const outputs: Record<string, unknown> = {};
    for (const [name, args] of Object.entries({ session_list: {}, session_read: { session_id: SESSION_IDS.S1 },
      session_search: { query: 'not-indexed', session_id: SESSION_IDS.S1 }, session_info: { session_id: SESSION_IDS.S1 } })) {
      outputs[name] = await tools[name]!.execute(args, ctx);
      expect(JSON.parse(outputs[name] as string).unavailable).toBeUndefined();
      expect(JSON.parse(outputs[name] as string).error).toBeUndefined();
    }
    const root = resolveRootSession(sessionDb, SESSION_IDS.S4);
    expect(root.root).toBe(SESSION_IDS.S1);
    expect(root.evidence.method).toBe('host_parent_walk');
    const facts = producedTextFacts('雪\nline');
    expect(facts).toEqual({ utf8_bytes: 8, lines: 2, native_truncation: { lines: 2000, bytes: 51200 }, serialization: 'returned_text' });
    expect(appendSearchObservation(db, sessionDb, { kind: 'search', ownerProjectUuid: 'fixture', executorSessionId: SESSION_IDS.S4,
      executorMessageId: 'msg_fixture', observedAgentId: 'build', startedAtMs: 1, producedAtMs: 2, payload: { produced: facts } })).toBe(true);
    expect(sql.some(query => query.includes('WITH RECURSIVE chain'))).toBe(true);
    // The scratch runner executes this exact test against 956308e's two original
    // modules and the candidate, then compares these outputs and ALL SQL verbatim.
    // The supervisor deliberately strips arbitrary environment variables; stdout
    // is its supported child-result channel. The scratch runner decodes this line.
    console.log(`P2A_DEFAULT_CAPTURE:${Buffer.from(JSON.stringify({ outputs, root, facts, sql }, null, 2)).toString('base64')}`);
  } finally { hostSpy.mockRestore(); dbSpy.mockRestore(); sessionDb.close(); db.close(); }
});
