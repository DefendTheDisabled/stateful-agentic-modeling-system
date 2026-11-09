/** P7 bulk text reader, bound to Core 011c55d8ae. No host iterator/snapshot crosses a yield.
 * Mirrors §5.5/publicProjection and SessionLegacy's compaction upgrade, not P3's stimulus.
 * SQL returns text only: native session_part wins over imported inline assistant content.
 */
import type { Database } from 'bun:sqlite';
import { directoryCandidateSql, type SessionOwnership } from '../../session/session-directory.js';

export interface IndexMessage { id: string; seq: number; position: number; role: 'user' | 'assistant'; text: string }
export interface IndexSession { id: string; directory: string; time_created: number }
const original = `json_type(m.data,'$.metadata.acf.copyOf') IS NOT 'text'`;
const localSummary = `(m.type != 'compaction' OR (json_extract(m.data,'$.status')='completed' AND
  (CASE WHEN json_type(m.data,'$.providerContext')='object' THEN json_type(m.data,'$.providerContext.messages')
    ELSE json_type(m.data,'$.native.messages') END) IS NULL))`;
const publicRow = `${original} AND m.type IN ('user','synthetic','assistant','compaction') AND ${localSummary}`;

export class IndexSource {
  readonly legacy: boolean;
  constructor(readonly db: Database) {
    for (const [table, required] of Object.entries({
      session_v2: ['id','directory','time_created'], session_message: ['id','session_id','seq','type','data','time_created'],
      session_part: ['message_id','session_id','ordinal','type','data'], event_sequence: ['aggregate_id','seq'],
    })) {
      const columns = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name));
      if (required.some(name => !columns.has(name))) throw new Error(`session store schema unavailable: ${table}`);
    }
    this.legacy = db.query<{ n: number }, []>(`SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('message','part')`).get()!.n === 2;
  }
  facts(id: string): IndexSession | null {
    return this.db.query<IndexSession, [string]>('SELECT id,directory,time_created FROM session_v2 WHERE id=?').get(id);
  }
  /** Bus.latestSequence's indexed metadata, plus the stored-row extent; not a time cursor.
   * Used only within this activation. Every new activation verifies text again (restore coverage).
   */
  signature(id: string): string {
    return JSON.stringify(this.db.query(`SELECT s.directory,s.time_created,
      (SELECT seq FROM event_sequence WHERE aggregate_id=s.id) event_seq,
      (SELECT max(seq) FROM session_message WHERE session_id=s.id) last_seq,
      (SELECT count(*) FROM session_message WHERE session_id=s.id) messages
      FROM session_v2 s WHERE s.id=?`).get(id));
  }
  sessions(after: string, ownership: SessionOwnership, own: string[]): IndexSession[] {
    return this.db.query<IndexSession, [string,string,string]>(`SELECT id,directory,time_created FROM session_v2
      WHERE id>? AND (id IN (SELECT value FROM json_each(?)) OR ${directoryCandidateSql('directory', ownership.platform)}
      IN (SELECT value FROM json_each(?))) ORDER BY id LIMIT 64`).all(after, JSON.stringify(own), JSON.stringify(ownership.candidateDirectoryValues()));
  }
  page(id: string, after: number, position: number): IndexMessage[] {
    const rows = this.db.query<{ id: string; seq: number; type: string; text: string; created: number; notice: number }, [string,number]>(`
      SELECT m.id,m.seq,m.type,m.time_created created,
      (m.type='synthetic' AND json_type(m.data,'$.metadata.stored_notice') IS NOT NULL AND json_type(m.data,'$.metadata.stored_notice')!='null') notice,
      CASE WHEN m.type IN ('user','synthetic') THEN json_extract(m.data,'$.text')
        WHEN m.type='compaction' THEN json_extract(m.data,'$.summary')
        WHEN json_extract(m.data,'$.finish')='content-filter' OR json_extract(m.data,'$.error.type')='provider.content-filter' THEN ''
        WHEN EXISTS (SELECT 1 FROM session_part p WHERE p.message_id=m.id) THEN
          (SELECT group_concat(text,char(10)) FROM (SELECT json_extract(p.data,'$.text') text FROM session_part p
           WHERE p.message_id=m.id AND p.type='text' AND json_extract(p.data,'$.text')!='' ORDER BY p.ordinal))
        ELSE (SELECT group_concat(text,char(10)) FROM (SELECT json_extract(p.value,'$.text') text FROM json_each(m.data,'$.content') p
          WHERE json_extract(p.value,'$.type')='text' AND json_extract(p.value,'$.text')!='' ORDER BY p.key)) END text
      FROM session_message m WHERE m.session_id=? AND m.seq>? AND ${publicRow} ORDER BY m.seq LIMIT 64`).all(id, after);
    return rows.map((row, index) => {
      if (row.text !== null && typeof row.text !== 'string') throw new Error(`session text unavailable: ${row.id}`);
      const role = row.type === 'assistant' || row.type === 'compaction' ? 'assistant' : 'user';
      let text = row.notice ? '' : row.text ?? '';
      if (text && role === 'user' && this.legacy) text = this.importedUserText(id, row.id, row.created, row.type, text);
      return { id: row.id, seq: row.seq, position: position + index, role, text: text.trim() };
    });
  }
  /** Retained v1 text parts distinguish authored lookalikes from importer-added file/subtask prose.
   * Generated mixed-user IDs have a collision-safe numeric suffix; the original always exists.
   */
  private importedUserText(session: string, id: string, created: number, type: string, visible: string): string {
    const origins = this.db.query<{ id: string; notice: number }, [string,number]>(`SELECT id,(json_extract(data,'$.notice') IS NOT NULL) notice
      FROM message WHERE session_id=? AND time_created=?
      AND json_extract(data,'$.role')='user' ORDER BY length(id) DESC`).all(session, created);
    const origin = origins.find(row => row.id === id || id.startsWith(row.id + '_') && /^[1-9][0-9]*$/.test(id.slice(row.id.length + 1)));
    if (!origin) return visible;
    if (origin.notice) return '';
    const parts = this.db.query<{ id:string; type: string; text: string | null; ignored: number | null; synthetic: number | null }, [string,string]>(`
      SELECT id,json_extract(data,'$.type') type,CASE WHEN json_extract(data,'$.type')='text' THEN json_extract(data,'$.text') END text,json_extract(data,'$.ignored') ignored,
        json_extract(data,'$.synthetic') synthetic FROM part WHERE session_id=? AND message_id=?`).all(session, origin.id).sort((a,b)=>a.id.localeCompare(b.id));
    const ignoredOnly = parts.length > 0 && parts.every(p => p.type === 'text' && p.ignored === 1);
    return parts.filter(p => p.type === 'text' && typeof p.text === 'string' && (ignoredOnly
      || !p.ignored && (type === 'synthetic' ? p.synthetic === 1 : !p.synthetic)))
      .map(p => p.text!).filter(text => visible.includes(text)).join('\n\n');
  }
}
