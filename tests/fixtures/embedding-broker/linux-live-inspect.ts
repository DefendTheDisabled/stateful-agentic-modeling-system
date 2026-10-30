/** Read-only physical vector/attribution instrument for owned G9 fixtures. */
import { Database } from 'bun:sqlite';
import { loadExtensions } from '../../../src/core/database.js';
const db = new Database(process.argv[2]!, { readonly: true });
if (!loadExtensions(db).vecLoaded) throw new Error('inspection extension unavailable');
const vectors: Record<string, unknown> = {};
for (const [table, column] of [['vec_state_entries', 'content_embedding'],
  ['vec_project_files', 'chunk_embedding'], ['vec_session_messages', 'content_embedding']]) {
  const rows = db.query(`SELECT rowid, ${column} AS embedding FROM ${table}`).all() as {rowid: number; embedding: Uint8Array}[];
  vectors[table!] = rows.map(row => {
    const bytes = Buffer.from(row.embedding);
    const floats = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    const attribution = db.query('SELECT execution_binding, embedding_path FROM vector_attribution WHERE vec_table=? AND vec_rowid=?')
      .get(table!, row.rowid);
    return { rowid: row.rowid, bytes: bytes.length, dimensions: floats.length,
      finite: Array.from(floats).every(Number.isFinite),
      norm: Math.sqrt(floats.reduce((sum, n) => sum + n * n, 0)), attribution };
  });
}
console.log(JSON.stringify({ vectors,
  states: db.query('SELECT entry_id, title, content, embedding_status FROM state_entries').all(),
  files: db.query('SELECT m.file_path, f.embedding_status FROM project_files f JOIN project_file_manifest m ON m.id=f.file_id').all(),
  sessions: db.query('SELECT embedding_status, count(*) AS count FROM session_message_embeddings GROUP BY embedding_status').all(),
}));
db.close();
