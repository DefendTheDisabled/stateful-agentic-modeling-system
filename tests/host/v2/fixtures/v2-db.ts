import { Database } from 'bun:sqlite';
import { SessionOwnership } from '../../../../src/session/session-directory.js';

export const listScope = (projectPath = 'C:/repository/sub-a', ownIds: string[] = []) => ({ ownIds,
  ownership: new SessionOwnership({ projectPath, sourceKey: null, tenureExpected: () => false }) });

/** Vendored relevant CREATE TABLE statements, schema.gen.ts:102–118,160–170,184–224,
 * OpenCode 588c9f7eee75019faa26d9aa8e4add6b6a212225; session_part added from a0ff01241f
 * packages/core/src/session/sql.ts:110-131 (CP-stm-107 console). Not a renamed v1 fixture. */
export const V2_DDL = `
CREATE TABLE project (
  id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text, icon_url text,
  icon_url_override text, icon_color text, time_created integer NOT NULL, time_updated integer NOT NULL,
  time_initialized integer, time_active integer DEFAULT 0 NOT NULL, time_archived integer,
  sandboxes text NOT NULL, commands text
);
CREATE TABLE session_message (
  id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
  time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL,
  CONSTRAINT fk_session_message_session_id_session_v2_id_fk FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE
);
CREATE TABLE session_v2 (
  id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text,
  fork_session_id text, fork_boundary text, slug text NOT NULL, directory text NOT NULL, path text,
  title text, version text NOT NULL, share_url text, summary_additions integer, summary_deletions integer,
  summary_files integer, summary_diffs text, metadata text, cost real DEFAULT 0 NOT NULL,
  tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL,
  tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL,
  tokens_cache_write integer DEFAULT 0 NOT NULL, revert text, permission text, agent text, model text,
  time_created integer NOT NULL, time_updated integer NOT NULL, time_idle integer, time_viewed integer,
  idle_outcome text, time_compacting integer, time_archived integer, time_suspended integer,
  resume_attempts integer DEFAULT 0 NOT NULL,
  CONSTRAINT fk_session_v2_project_id_project_id_fk FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
);
CREATE INDEX session_v2_parent_idx ON session_v2(parent_id);
CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message(session_id,seq);
CREATE INDEX session_message_session_type_seq_idx ON session_message(session_id,type,seq);
CREATE INDEX session_message_session_time_created_id_idx ON session_message(session_id,time_created,id);
CREATE TABLE session_part (
  message_id text NOT NULL REFERENCES session_message(id) ON DELETE CASCADE,
  session_id text NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE,
  ordinal integer NOT NULL, type text NOT NULL, call_id text,
  time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL,
  PRIMARY KEY(message_id, ordinal)
);
CREATE INDEX session_part_session_message_idx ON session_part(session_id,message_id,ordinal);`;

export function v2Database(path = ':memory:') {
  const db = new Database(path);
  db.exec(V2_DDL);
  return db;
}
export function seedSession(db: Database, id: string, options: { project?: string; directory?: string; parent?: string; fork?: string;
  agent?: string; created?: number; updated?: number } = {}) {
  db.query("INSERT OR IGNORE INTO project (id,worktree,time_created,time_updated,sandboxes) VALUES (?, 'C:/repository', 1, 1, '[]')").run(options.project ?? 'p');
  db.query(`INSERT INTO session_v2 (id,project_id,parent_id,fork_session_id,slug,directory,version,agent,time_created,time_updated)
    VALUES (?,?,?,?,?,?,'test',?,?,?)`).run(id, options.project ?? 'p', options.parent ?? null, options.fork ?? null, id,
    options.directory ?? 'C:/repository/sub-a', options.agent ?? null, options.created ?? 1, options.updated ?? options.created ?? 1);
}
export function seedMessage(db: Database, sessionID: string, seq: number, type: string, data: object, id = `msg_${sessionID}_${seq}`) {
  db.query('INSERT INTO session_message (id,session_id,type,seq,time_created,time_updated,data) VALUES (?,?,?,?,?,?,?)')
    .run(id, sessionID, type, seq, seq * 1000, seq * 1000, JSON.stringify(data));
}
