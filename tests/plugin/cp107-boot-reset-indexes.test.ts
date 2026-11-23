import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import ts from 'typescript';
import { shutdownPlugin } from '../../src/plugin/index.js';
import { ensureBootIndexes as ensureEmbeddingResetIndexes } from '../../src/core/boot-indexes.js';
import { initializeProjectDatabase, getMigrationManifest } from '../../src/core/migrations.js';
import { admitDatabase } from '../../src/host/v2/admission.js';
import { initializeTestPlugin } from '../fixtures/plugin-test-helpers.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { ENTRY_TYPES } from '../../src/types.js';

const root = resolve(import.meta.dir, '../..');
// The isolation supervisor owns these fixture roots and removes them after the child exits,
// when Bun's unfinalized temporary migration statements cannot hold Windows file handles.
const names = ['idx_entries_embedding_retry', 'idx_files_embedding_claimed', 'idx_files_span_cover'];
const indexes = (db: Database) => db.query<{ name: string }, []>(
  "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_entries_embedding_retry','idx_files_embedding_claimed','idx_files_span_cover') ORDER BY name",
).all().map(row => row.name);

/** Explain the shipped reset texts, not a simplified statement sharing only their WHERE clause. */
function resetQueries() {
  const ast = ts.createSourceFile('index.ts', readFileSync(join(root, 'src/plugin/index.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
  const sql: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'db.prepare') {
      const arg = node.arguments[0];
      let text: string | undefined;
      if (arg && ts.isStringLiteralLike(arg)) text = arg.text;
      else if (arg && ts.isTemplateExpression(arg)) {
        text = arg.head.text;
        for (const span of arg.templateSpans) {
          expect(span.expression.getText(ast)).toBe('ACTIVE_ENTRY_TYPE_SQL_LIST');
          text += ENTRY_TYPES.map(type => `'${type}'`).join(', ') + span.literal.text;
        }
      }
      if (text && /^UPDATE (project_files|state_entries) SET embedding_status/.test(text)) sql.push(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  expect(sql).toHaveLength(4);
  return sql;
}

function fresh(path = ':memory:') {
  const db = new Database(path);
  expect(initializeProjectDatabase(db).migrationResult.success).toBeTrue();
  return db;
}

test('all four host/no-host reset plans change from table SCAN to the specific partial index', () => {
  const db = fresh();
  try {
    const sql = resetQueries();
    const plan = (query: string) => db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(query.includes('json_each') ? ['[]'] : []))
      .map(row => (row as { detail: string }).detail).join(' / ');
    for (const query of sql) expect(plan(query)).toContain(`SCAN ${query.includes('UPDATE project_files') ? 'project_files' : 'state_entries'}`);
    ensureEmbeddingResetIndexes(db);
    for (const query of sql) {
      const table = query.includes('UPDATE project_files') ? 'project_files' : 'state_entries';
      expect(plan(query)).toContain(table === 'project_files' ? 'idx_files_embedding_claimed' : 'idx_entries_embedding_retry');
      expect(plan(query)).not.toContain(`SCAN ${table}`);
    }
  } finally { db.close(); }
});

test('idempotent creation preserves rows, other schema objects and migration stamps (still 23)', () => {
  const db = fresh();
  try {
    db.exec("INSERT INTO state_entries(entry_id,type,title,content,actor_type,embedding_status) VALUES('r:1','observation','retained','content','agent','failed')");
    const snapshot = () => JSON.stringify([
      db.query("SELECT type,name,sql FROM sqlite_master WHERE type != 'index' ORDER BY type,name").all(),
      db.query('SELECT * FROM state_entries ORDER BY id').all(),
      db.query('SELECT * FROM schema_migrations ORDER BY version').all(),
    ]);
    const before = snapshot();
    const schemaVersion = db.query('PRAGMA schema_version').get();
    ensureEmbeddingResetIndexes(db);
    expect(indexes(db)).toEqual(names);
    expect(snapshot()).toBe(before);
    const installedVersion = db.query('PRAGMA schema_version').get();
    expect(installedVersion).not.toEqual(schemaVersion);
    ensureEmbeddingResetIndexes(db);
    expect(db.query('PRAGMA schema_version').get()).toEqual(installedVersion);
    expect(snapshot()).toBe(before);
    expect(db.query('SELECT MAX(version) version FROM schema_migrations').get()).toEqual({ version: 23 });
  } finally { db.close(); }
});

test('indexed resets preserve live claims and the existing file/state retry distinction', () => {
  for (const sql of resetQueries()) {
    const db = fresh();
    try {
      db.exec(`INSERT INTO state_entries(id,entry_id,type,title,content,actor_type,embedding_status) VALUES
        (1,'r:1','observation','held','kept','agent','in_progress'),
        (2,'r:2','observation','failed','kept','agent','failed'),
        (3,'r:3','observation','done','kept','agent','complete');
        INSERT INTO project_file_manifest(id,file_path,file_hash,file_mtime,file_size) VALUES(1,'kept.md','h',1,3);
        INSERT INTO project_files(id,file_id,section_key,section_hash,chunk_content,embedding_status) VALUES
        (1,1,'a','h','kept','in_progress'),(2,1,'b','h','kept','failed'),(3,1,'c','h','kept','complete')`);
      ensureEmbeddingResetIndexes(db);
      const host = sql.includes('json_each');
      db.prepare(sql).run(...(host ? ['[1]'] : []));
      const table = sql.includes('UPDATE project_files') ? 'project_files' : 'state_entries';
      const statuses = db.query(`SELECT embedding_status FROM ${table} ORDER BY id`).all()
        .map(row => (row as { embedding_status: string }).embedding_status);
      expect(statuses).toEqual([host ? 'in_progress' : 'pending', table === 'state_entries' ? 'pending' : 'failed', 'complete']);
    } finally { db.close(); }
  }
});

test('busy installation defers, restores the timeout and retries next activation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cp107-reset-busy-'));
  const path = join(directory, 'sams.db'), db = fresh(path), holder = new Database(path);
  try {
    db.exec('PRAGMA busy_timeout = 817');
    holder.exec('BEGIN IMMEDIATE');
    expect(() => ensureEmbeddingResetIndexes(db)).not.toThrow();
    expect(indexes(db)).toEqual([]);
    expect(db.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 817 });
    holder.exec('ROLLBACK');
    ensureEmbeddingResetIndexes(db);
    expect(indexes(db)).toEqual(names);
    expect(db.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 817 });
  } finally { if (holder.inTransaction) holder.exec('ROLLBACK'); holder.close(); db.close(); }
});

test('query-only and native readonly handles cannot install indexes; neither throws', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cp107-reset-readonly-'));
  const path = join(directory, 'sams.db'), db = fresh(path);
  let readonly: Database | undefined;
  try {
    db.exec('PRAGMA query_only = ON');
    ensureEmbeddingResetIndexes(db);
    expect(indexes(db)).toEqual([]);
    readonly = new Database(path, { readonly: true });
    ensureEmbeddingResetIndexes(readonly);
    expect(indexes(readonly)).toEqual([]);
  } finally { readonly?.close(); db.close(); }
});

test('a rollback-journal exclusive writer cannot turn the index existence check into a full busy-timeout wait', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cp107-reset-schema-busy-'));
  const path = join(directory, 'sams.db'), db = fresh(path), holder = new Database(path);
  try {
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=5000');
    holder.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    const started = performance.now();
    const results = ensureEmbeddingResetIndexes(db);
    expect(performance.now() - started).toBeLessThan(1000); // opposite result from the unguarded 5 s schema read
    expect(results).toHaveLength(3);
    expect(results.every(row => row.status === 'deferred' && row.reason === 'busy')).toBeTrue();
    expect(db.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
    holder.exec('ROLLBACK');
    expect(ensureEmbeddingResetIndexes(db).every(row => row.status === 'created')).toBeTrue();
  } finally { if (holder.inTransaction) holder.exec('ROLLBACK'); holder.close(); db.close(); }
});

test('real initializePlugin installs all boot indexes before reset, in the ordinary no-host route', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cp107-reset-startup-'));
  mkdirSync(join(directory, '.state'));
  const db = fresh(join(directory, '.state', 'sams.db'));
  db.exec("INSERT INTO state_entries(entry_id,type,title,content,actor_type,embedding_status) VALUES('boot:1','observation','retry','content','agent','failed')");
  db.close();
  let state: ReturnType<typeof initializeTestPlugin> | undefined;
  try {
    state = initializeTestPlugin({ projectPath: directory, embeddingProvider: new MockEmbeddingProvider() });
    expect(indexes(state.db!)).toEqual(names);
    expect(state.db!.query('SELECT MAX(version) version FROM schema_migrations').get()).toEqual({ version: 23 });
    expect(state.db!.query("SELECT embedding_status FROM state_entries WHERE entry_id='boot:1'").get()).toEqual({ embedding_status: 'pending' });
  } finally { if (state) shutdownPlugin(state); }
});

test('all three rollback packets admit the extra indexes, with their unchanged real guards', () => {
  // Their migration/shape guards are byte-identical, and so is admission.ts apart from release item L's registry
  // gate (the probe of <root>/_dev-registry now needs dev_registry). admitDatabase, the guard exercised below, is
  // untouched by that difference. Running these same guards against this fixture therefore exercises each packet,
  // without a second checkout or Core. SHA-256 of each guard file in all three packets (commits 665b2b20, 747d26aa
  // and 277d165e hold the same bytes), so the test needs no particular history.
  // Exact text, so no other line can hide inside the difference.
  const gated = "    // Release item L (K-06): the registry pseudo-project exists only where the home enables it. Probing an\n"
    + "    // ordinary sibling named _dev-registry would refuse a contained project whose roots do not reach it.\n"
    + "    const registry = join(root, '_dev-registry');\n"
    + "    if (config.dev_registry && existsSync(registry)) admitPath?.(join(registry, '.state', 'sams.db'));\n";
  const ungated = "    const registry = join(root, '_dev-registry');\n"
    + "    if (existsSync(registry)) admitPath?.(join(registry, '.state', 'sams.db'));\n";
  // CP-107 M1 relocated this exact definition to narrow the reader's import graph.
  // Check the relocated bytes before reversing only the move for the old guards.
  const ddl = [
    'export const SESSION_INDEX_DIRECTORIES_DDL = `CREATE TABLE IF NOT EXISTS session_index_directories (',
    '    session_id TEXT PRIMARY KEY,',
    '    directory_key TEXT,',
    '    source_key TEXT,',
    '    CHECK (directory_key IS NULL OR source_key IS NOT NULL)',
    ') STRICT;`;',
  ].join('\n');
  const moved = readFileSync(join(root, 'src/session/session-directory.ts'), 'utf8');
  expect(moved.match(/^export const SESSION_INDEX_DIRECTORIES_DDL = `[^`]+`;$/gm)).toEqual([ddl]);
  const imported = "import { SESSION_INDEX_DIRECTORIES_DDL } from '../session/session-directory.js';";
  const replaceOnce = (text: string, from: string, to: string): string | null =>
    text.split(from).length === 2 ? text.replace(from, to) : null;
  const asPacket = (path: string, text: string): string | null => {
    if (path === 'src/host/v2/admission.ts') return replaceOnce(text, gated, ungated);
    if (path === 'src/core/migrations.ts') {
      const without = replaceOnce(text, `${imported}\r\n`, '');
      return without === null ? null : replaceOnce(without, '  VECTOR_ATTRIBUTION_DDL,\r\n',
        '  VECTOR_ATTRIBUTION_DDL,\r\n  SESSION_INDEX_DIRECTORIES_DDL,\r\n');
    }
    if (path === 'src/core/schema.ts') {
      const without = replaceOnce(text, `${imported}\n`, '');
      const anchor = 'const SESSION_CONTENT_FTS_DDL = ';
      return without === null ? null : replaceOnce(without, anchor, `${ddl.replaceAll('\n', '\r\n')}\r\n\r\n${anchor}`);
    }
    return text;
  };
  // Confusable negative: any other change inside the block (here executable code in place of the second comment line)
  // must not normalize to a packet's text.
  const current = readFileSync(join(root, 'src/host/v2/admission.ts'), 'utf8');
  const smuggled = current.replace(gated, gated.replace(/\n {4}\/\/ ordinary sibling[^\n]*\n/, '\n    setRemoteDatabaseAdmission(() => {});\n'));
  expect(smuggled).not.toBe(current);
  expect(asPacket('src/host/v2/admission.ts', smuggled)).toBeNull();
  const PACKET_GUARDS: Record<string, string> = {
    'src/host/v2/admission.ts': '2467d98a81970601b939f87139e0a70bbd2be19690e3a330e943edfe2ca21566',
    // migrations.ts, schema.ts and entry-links-schema.ts re-pinned after release F (7dccfad4), whose only changes to
    // them are comment lines (one, two and one); their executable text is unchanged.
    'src/core/migrations.ts': '53f15c9d208c305601db61fd7b053c89126cdcb0f08aa1c1a3dbd04d462ebbd7',
    'src/core/schema.ts': '83071b09f95cf94eb3b81587b1c901ede7d5003da5085db40ce933a7cb25fe11',
    'src/core/entry-links-schema.ts': '2c14111cba8d1db10734886c5f0b9265c6b8c8cc372088a7b22b1bd2360367ac',
    'src/core/table-definition.ts': 'd829b5fb37608a3db21ffc431c8b4fcb59a56d9bfc0ba1d6711f804a447b9968',
  };
  for (const [path, sha256] of Object.entries(PACKET_GUARDS)) {
    const normalized = asPacket(path, readFileSync(join(root, path), 'utf8'));
    expect(normalized).not.toBeNull();
    expect(createHash('sha256').update(normalized!).digest('hex')).toBe(sha256);
  }
  const admission = readFileSync(join(root, 'src/host/v2/admission.ts'), 'utf8');
  expect(admission).toContain('if (config.dev_registry && existsSync(registry))'); // the one intended difference
  const directory = mkdtempSync(join(tmpdir(), 'cp107-reset-rollback-'));
  const path = join(directory, 'sams.db'), db = fresh(path);
  try {
    ensureEmbeddingResetIndexes(db);
    expect(indexes(db)).toEqual(names);
    expect(() => admitDatabase(path)).not.toThrow();
    expect(initializeProjectDatabase(db).migrationResult).toMatchObject({ success: true, applied: [], current_version: 23 });
    const latest = Math.max(...getMigrationManifest().map(row => row.version));
    expect(latest).toBe(23);
    // Confusable negative: additional indexes are allowed; an unknown migration is NOT.
    db.prepare('INSERT INTO schema_migrations(version,name) VALUES (?,?)').run(latest + 1, 'foreign-newer-schema');
    expect(() => admitDatabase(path)).toThrow('newer SAMS version');
  } finally { db.close(); }
});
