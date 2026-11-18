import { afterEach } from 'bun:test';
import type { ToolContext } from '@sams/opencode-v2';
import { Database } from 'bun:sqlite';
import { initializeProjectDatabase } from '../../../src/core/migrations.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { createOpenCodeTools } from '../../../src/plugin/tools.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { adaptTools, pendingObservationHost, pendingSessionOperations } from '../../../src/host/v2/tools.js';
import { fakeHost } from './fake-host.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
export function call(sessionID = 'ses_a', agent = 'state-manager', controller = new AbortController()): ToolContext {
  return { sessionID, agent, messageID: `msg_${sessionID}`, id: `call_${sessionID}`, signal: controller.signal, progress: async () => {} };
}
export function text(result: { content: readonly { text: string }[] }) { return result.content[0]!.text; }
export async function world() {
  const db = new Database(':memory:');
  const initialized = initializeProjectDatabase(db);
  if (!initialized.migrationResult.success) throw new Error(initialized.migrationResult.error);
  const meta = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries({ project_id: 'p2-fixture', project_name: 'p2-fixture',
    project_uuid: 'c1070000-0000-4000-8000-000000000002', session_counter: '25', entry_sequence: '0',
    migration_status: 'adopted', hook_enabled: 'true', backup_change_counter: '0' })) meta.run(key, value);
  const host = fakeHost('/p2-fixture');
  const activation = new Activation('/p2-fixture');
  activation.own('fixture-db', () => db.close());
  cleanups.push(activation.cleanup);
  const deps = { db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
    projectPath: '/p2-fixture', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
    sessionOperations: pendingSessionOperations, observationHost: pendingObservationHost };
  const definitions = createOpenCodeTools(deps);
  await adaptTools(host, activation, definitions);
  return { db, deps, definitions, host, activation };
}
