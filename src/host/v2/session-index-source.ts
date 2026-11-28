/** P7 bulk text reader, targeting Core f8b6a85654. Native qualification is separate.
 * No host iterator/snapshot crosses a yield.
 * Mirrors §5.5/publicProjection and SessionLegacy's compaction upgrade, not P3's stimulus.
 * SQL returns text only: native session_part wins over imported inline assistant content.
 */
import type { Database } from 'bun:sqlite';
import { watchStatements } from '../../core/slow-statement.js';
import { directoryCandidateSql, type SessionOwnership } from '../../session/session-directory.js';

export interface IndexMessage {
  id: string;
  seq: number;
  position: number;
  role: 'user' | 'assistant';
  text: string;
  completed: boolean;
}

export interface IndexSession {
  id: string;
  directory: string;
  time_created: number;
}

const original = `json_type(m.data,'$.metadata.acf.copyOf') IS NOT 'text'`;
const localSummary = `(m.type != 'compaction' OR (json_extract(m.data,'$.status')='completed' AND
  (CASE WHEN json_type(m.data,'$.providerContext')='object' THEN json_type(m.data,'$.providerContext.messages')
    ELSE json_type(m.data,'$.native.messages') END) IS NULL))`;
const publicRow = `m.type IN ('user','synthetic','assistant','compaction') AND ${original} AND ${localSummary}`;

export class IndexSource {
  constructor(readonly db: Database) {
    watchStatements(db, 'opencode-v2-index');
    for (const [table, required] of Object.entries({
      session_v2: ['id', 'directory', 'time_created'],
      session_message: ['id', 'session_id', 'seq', 'type', 'data', 'time_created'],
      session_part: ['message_id', 'session_id', 'ordinal', 'type', 'data'],
      event_sequence: ['aggregate_id', 'seq'],
      _acf_message_update: ['id', 'session_id', 'seq'],
      _acf_session_history: ['session_id', 'generation', 'removed_seq'],
    })) {
      const columns = new Set(
        db
          .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
          .all()
          .map(row => row.name),
      );
      if (required.some(name => !columns.has(name))) throw new Error(`session store schema unavailable: ${table}`);
    }
  }

  facts(id: string): IndexSession | null {
    return this.db.query<IndexSession, [string]>('SELECT id,directory,time_created FROM session_v2 WHERE id=?').get(id);
  }

  /** A fresh store or completed import is ready to index. */
  importReady(): boolean {
    const columns = new Set(
      this.db
        .query<{ name: string }, []>('PRAGMA table_info(kv)')
        .all()
        .map(row => row.name),
    );
    if (!columns.has('key') || !columns.has('value')) throw new Error('session import state unavailable: kv');
    const row = this.db.query<{ phase: string | null }, []>(
      `SELECT CASE WHEN json_valid(value) THEN json_extract(value,'$.phase') END phase
       FROM kv WHERE key='migration.v1-v2'`,
    ).get();
    return !row || row.phase === 'completed';
  }

  revision(id: string): { event: number; life: string; removed: number } {
    const r = this.db
      .query<{ event: number | null; life: string | null; removed: number | null }, [string]>(
        `SELECT
      (SELECT seq FROM event_sequence WHERE aggregate_id=s.id) event,h.generation life,h.removed_seq removed
      FROM session_v2 s LEFT JOIN _acf_session_history h ON h.session_id=s.id WHERE s.id=?`,
      )
      .get(id);
    return { event: r?.event ?? -1, life: r?.life ?? 'initial', removed: r?.removed ?? -1 };
  }

  /** Bus metadata and row extent; paired with the indexed count for restart/reset catch-up. */
  signature(id: string): string {
    return JSON.stringify(
      this.db
        .query(
          `SELECT s.directory,s.time_created,
      (SELECT max(seq) FROM _acf_message_update WHERE session_id=s.id) updated_seq,
      (SELECT max(seq) FROM session_message WHERE session_id=s.id) last_seq,
      h.generation,h.removed_seq FROM session_v2 s LEFT JOIN _acf_session_history h ON h.session_id=s.id WHERE s.id=?`,
        )
        .get(id),
    );
  }

  shifted(id: string, since: number, through: number): boolean {
    return !!this.db
      .query(
        `SELECT 1 FROM _acf_message_update u JOIN session_message m ON m.id=u.id
      WHERE u.session_id=? AND u.seq>? AND m.seq<=? AND (m.type='compaction' OR
        (m.type IN ('user','synthetic','assistant') AND NOT (${original}))) LIMIT 1`,
      )
      .get(id, since, through);
  }

  updated(id: string, since: number, through: number): number[] {
    return this.db
      .query<{ seq: number }, [string, number, number, string, number, number]>(
        `SELECT m.seq FROM (
      SELECT id FROM session_message WHERE session_id=? AND seq>? AND seq<=?
      UNION SELECT u.id FROM _acf_message_update u JOIN session_message t ON t.id=u.id WHERE u.session_id=? AND u.seq>? AND t.seq<=?
      ) changed CROSS JOIN session_message m WHERE m.id=changed.id AND ${publicRow} ORDER BY m.seq`,
      )
      .all(id, since, through, id, since, through)
      .map(r => r.seq);
  }

  position(id: string, seq: number, last: number, total: number): number {
    return (
      total
      - this.db
        .query<{ n: number }, [string, number, number]>(
          `SELECT count(*) n FROM session_message m
      WHERE m.session_id=? AND m.seq>=? AND m.seq<=? AND ${publicRow}`,
        )
        .get(id, seq, last)!.n
    );
  }

  sessions(after: string, ownership: SessionOwnership, own: string[]): IndexSession[] {
    return this.db
      .query<IndexSession, [string, string, string]>(
        `SELECT id,directory,time_created FROM session_v2
      WHERE id>? AND (id IN (SELECT value FROM json_each(?)) OR ${directoryCandidateSql('directory', ownership.platform)}
      IN (SELECT value FROM json_each(?))) ORDER BY id LIMIT 64`,
      )
      .all(after, JSON.stringify(own), JSON.stringify(ownership.candidateDirectoryValues()));
  }

  page(id: string, after: number, position = 0, limit = 64, through = Number.MAX_SAFE_INTEGER): IndexMessage[] {
    const rows = this.db
      .query<
        {
          id: string;
          seq: number;
          type: string;
          text: string;
          notice: number;
          imported: number | null;
          subtasks: number;
          userOnly: number | null;
          position: number;
          completed: number;
        },
        (string | number)[]
      >(
        `
      SELECT m.id,m.seq,m.type,
      (json_type(m.data,'$.metadata.acf.importedV1')='true') imported,
      (json_type(m.data,'$.metadata.v1_subtasks') IS NOT NULL) subtasks,
      (json_type(m.data,'$.metadata.acf.userOnly')='true') userOnly,
      (m.type!='assistant' OR json_extract(m.data,'$.time.completed') IS NOT NULL) completed,
      (m.type='synthetic' AND json_type(m.data,'$.metadata.stored_notice') IS NOT NULL AND json_type(m.data,'$.metadata.stored_notice')!='null') notice,
      CASE WHEN m.type IN ('user','synthetic') THEN json_extract(m.data,'$.text')
        WHEN m.type='compaction' THEN json_extract(m.data,'$.summary')
        WHEN json_extract(m.data,'$.finish')='content-filter' OR json_extract(m.data,'$.error.type')='provider.content-filter' THEN ''
        WHEN EXISTS (SELECT 1 FROM session_part p WHERE p.message_id=m.id) THEN
          (SELECT group_concat(text,char(10)) FROM (SELECT json_extract(p.data,'$.text') text FROM session_part p
           WHERE p.message_id=m.id AND p.type='text' AND json_extract(p.data,'$.text')!='' ORDER BY p.ordinal))
        ELSE (SELECT group_concat(text,char(10)) FROM (SELECT json_extract(p.value,'$.text') text FROM json_each(m.data,'$.content') p
          WHERE json_extract(p.value,'$.type')='text' AND json_extract(p.value,'$.text')!='' ORDER BY p.key)) END text
      FROM session_message m WHERE m.session_id=? AND m.seq>? AND m.seq<=? AND ${publicRow}
      ORDER BY m.seq LIMIT ?`,
      )
      .all(id, after, through, limit);
    return rows.map((row, index) => {
      if (row.text !== null && typeof row.text !== 'string') throw new Error(`session text unavailable: ${row.id}`);
      const role = row.type === 'assistant' || row.type === 'compaction' ? 'assistant' : 'user';
      let text = row.notice ? '' : (row.text ?? '');
      if (text && role === 'user' && row.imported && !row.userOnly)
        text = importedUserText(text, row.type, !!row.subtasks);
      return {
        id: row.id,
        seq: row.seq,
        position: position + index,
        role,
        text: text.trim(),
        completed: !!row.completed,
      };
    });
  }

}

/** Core 84fd v1-migration.bun.ts:469–509,1723–1730. Only whole, single-line
 * template paragraphs are removed. Multiline references are conservatively retained;
 * an authored paragraph exactly matching a template is an accepted scope limit.
 */
export function importedUserText(text: string, type: string, subtasks: boolean): string {
  return text.split('\n\n').filter(paragraph =>
    !(type === 'synthetic' && subtasks && paragraph === 'The following tool was executed by the user')
    && (type !== 'user' || (
      !/^\[Local file reference: [^\r\n]+ \([^\r\n]+\)\. Historical Read output is retained in this conversation\.\]$/.test(paragraph)
      && !/^\[Attachment unavailable after migration: [^\r\n]+ \([^\r\n]+\)\]$/.test(paragraph)
      && !/^\[Local file reference: file:[^\r\n]+\. [^\r\n]+\]$/.test(paragraph))),
  ).join('\n\n');
}
