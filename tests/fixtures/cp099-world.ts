/**
 * CP-stm-099 test world: a local and a remote project in one federation, written by the ordinary writers, with the
 * real native and bridge tools over them. Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T00:19-05:00
 */
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS, type SamsConfig } from '../../src/plugin/config.js';
import { supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import type { EmbeddingProvider, SessionContext, SupersedeInput, UpdateInput, WriteInput } from '../../src/types.js';
import { createIsolatedTestDir } from './isolation-paths.js';

export const LOCAL_UUID = 'c0990000-0000-4000-8000-00000000a001';
export const LOCAL_ID = 'cp099-local';
export const REMOTE_UUID = 'c0990000-0000-4000-8000-00000000a002';
export const REMOTE_NAME = 'cp099-remote';
export const SESSION = 'ses_cp099_tool';

const WRITER: SessionContext = {
  session_id: 'ses_cp099_fixture', project_path: 'cp099-fixture', session_index: 7, session_injected: true,
  agent_name: 'cp099-fixture', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-24T00:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};

function seedMeta(db: Database, uuid: string, id: string, name: string, seqBase: number): void {
  const rows: Array<[string, string]> = [
    ['project_id', id], ['project_uuid', uuid], ['project_name', name], ['schema_version', '1'],
    ['embedding_model', 'nomic-embed-text-v1.5'], ['embedding_dimensions', '768'],
    ['entry_sequence', String(seqBase)], ['session_counter', '25'], ['primary_session_counter', '0'],
    ['migration_status', 'adopted'], ['hook_enabled', 'true'], ['backup_change_counter', '0'], ['backup_count', '0'],
  ];
  const stmt = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [key, value] of rows) stmt.run(key, value);
}

export interface Cp099World {
  dirs: string[];
  dbs: Database[];
  localDir: string;
  localDb: Database;
  remoteDb: Database;
  fedDb: Database;
  host: Database;
  sessions: SessionManager;
  create(db: Database, input: Partial<WriteInput> & { content: string }): Promise<string>;
  supersede(db: Database, entryId: string, newContent: string, title: string): Promise<string>;
  update(db: Database, entryId: string, change: Partial<UpdateInput>): Promise<void>;
  tools(config?: Partial<SamsConfig>, provider?: EmbeddingProvider | null): ReturnType<typeof createOpenCodeTools>;
  bridge(config?: Partial<SamsConfig>): ReturnType<typeof createMCPTools>;
  ctx(messageID: string, extra?: Record<string, unknown>): Record<string, unknown>;
}

export async function buildCp099World(): Promise<Cp099World> {
  const dirs: string[] = [];
  const dbs: Database[] = [];
  const dir = (prefix: string): string => { const d = createIsolatedTestDir(prefix); dirs.push(d); return d; };
  const localDir = dir('cp099-local-');
  mkdirSync(join(localDir, '.state'), { recursive: true });
  // Migrated like a real project (search observations included, migration 14), so A2 records are written.
  const localDb = new Database(join(localDir, '.state', 'sams.db'), { create: true });
  localDb.exec('PRAGMA journal_mode = WAL');
  localDb.exec('PRAGMA foreign_keys = ON');
  const { migrationResult } = initializeProjectDatabase(localDb);
  if (!migrationResult.success) throw new Error(migrationResult.error);
  dbs.push(localDb);
  seedMeta(localDb, LOCAL_UUID, LOCAL_ID, LOCAL_ID, 100);
  const remoteDir = dir('cp099-remote-');
  mkdirSync(join(remoteDir, '.state'), { recursive: true });
  const remoteDb = new Database(join(remoteDir, '.state', 'sams.db'), { create: true });
  remoteDb.exec('PRAGMA journal_mode = WAL');
  remoteDb.exec('PRAGMA foreign_keys = ON');
  applySchema(remoteDb);
  dbs.push(remoteDb);
  seedMeta(remoteDb, REMOTE_UUID, REMOTE_NAME, REMOTE_NAME, 0);
  const fedDb = openFederation(dir('cp099-fed-'));
  dbs.push(fedDb);
  registerProject(fedDb, LOCAL_UUID, localDir, LOCAL_ID);
  registerProject(fedDb, REMOTE_UUID, remoteDir, REMOTE_NAME);
  const host = new Database(':memory:');
  dbs.push(host);
  host.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT)');
  host.exec(`INSERT INTO session VALUES ('ses_root', NULL), ('${SESSION}', 'ses_root'), ('ses_child', '${SESSION}')`);
  const sessions = new SessionManager();
  sessions.getOrCreateSession(localDb, SESSION, localDir, 'build');
  const world: Cp099World = {
    dirs, dbs, localDir, localDb, remoteDb, fedDb, host, sessions,
    async create(db, input) {
      const out = await writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', ...input } as WriteInput, null, WRITER);
      if (out.action !== 'CREATE') throw new Error(`fixture: expected CREATE, got ${out.action}`);
      return out.entry_id;
    },
    async supersede(db, entryId, newContent, title) {
      return (await supersedeEntry(db, { entry_id: entryId, new_content: newContent, title, reason: 'cp099 fixture supersession' } as SupersedeInput, null, WRITER)).new_entry_id;
    },
    async update(db, entryId, change) {
      const version = db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(entryId)!.version;
      await updateEntry(db, { entry_id: entryId, version, ...change } as UpdateInput, null, WRITER);
    },
    tools(config = {}, provider = null) {
      return createOpenCodeTools({ db: localDb, readDb: localDb, embeddingProvider: provider, sessionManager: sessions, federationDb: fedDb,
        projectPath: localDir, sessionDb: host, resolvedConfig: { ...CONFIG_DEFAULTS, ...config } });
    },
    bridge(config = {}) {
      return createMCPTools({ db: localDb, readDb: localDb, embeddingProvider: null, sessionContext: sessions.getOrCreateSession(localDb, SESSION, localDir, 'build').context,
        federationDb: fedDb, projectId: LOCAL_ID, sessionDb: host, resolvedConfig: { ...CONFIG_DEFAULTS, ...config } });
    },
    ctx(messageID, extra = {}) {
      return { sessionID: SESSION, messageID, agent: 'build', directory: localDir, worktree: localDir,
        abort: new AbortController().signal, metadata: () => {}, ask: async () => {}, ...extra };
    },
  };
  return world;
}

export function disposeCp099World(w: Cp099World): void {
  for (const db of w.dbs) {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* in-memory or closed */ }
    try { db.close(); } catch { /* ignore */ }
  }
  Bun.gc(true);
  Bun.sleepSync(50);
  for (const d of w.dirs) { try { if (existsSync(d)) rmSync(d, { recursive: true, force: true }); } catch { /* supervised cleanup */ } }
}

/** Events recorded by A2 in the local database, oldest first, payloads parsed. */
export function observations(db: Database): Array<{ kind: string; observation_id: string; host_call_id: string | null; payload_version: number; payload: any }> {
  return db.query<{ kind: string; observation_id: string; host_call_id: string | null; payload_version: number; payload_json: string }, []>(
    'SELECT kind, observation_id, host_call_id, payload_version, payload_json FROM search_observations ORDER BY event_seq').all()
    .map(r => ({ kind: r.kind, observation_id: r.observation_id, host_call_id: r.host_call_id, payload_version: r.payload_version, payload: JSON.parse(r.payload_json) }));
}
