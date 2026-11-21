import { describe, test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { applySchema } from '../../src/core/schema.js';
import { runMigrations, getMigrationManifest } from '../../src/core/migrations.js';
import { VECTOR_PROVENANCE_MIGRATION_VERSION, VECTOR_PROVENANCE_MIGRATION_NAME } from '../../src/core/schema.js';
import { applyFileLayoutSchema, missingFileLayoutGuards, fileLayoutPredecessorConflict, FILE_LAYOUT_MIGRATION_VERSION,
  FILE_LAYOUT_PREDECESSOR_VERSION, FILE_LAYOUT_PREDECESSOR_NAME } from '../../src/core/file-layout-schema.js';
import { FileScope } from '../../src/files/scope.js';
import { attachFileProducer, publishFileSourceScan, publishFileSourceReady, fileSourceState, fileProducerMatches,
  resetFileSourceReadiness, initialiseFileSourceReadiness } from '../../src/files/source-state.js';

function fixture(): Database { const db = new Database(':memory:'); applySchema(db); return db; }
const scan = { unresolved: [], excluded_files_observed: {}, pruned_dirs: {} };
function manifest(db: Database, scope = 1, error: string | null = null): number {
  const r = db.prepare(`INSERT INTO project_file_manifest(file_path,file_hash,file_mtime,file_size,layout_version,
    scope_generation,source_revision,index_status,error_message) VALUES(?,?,0,1,0,?,1,?,?)`)
    .run(`f${Math.random()}.md`, 'hash', scope, error === null ? 'pending' : 'error', error);
  return Number(r.lastInsertRowid);
}

describe('CP111 structural source state (migration 19 after genuine 18)', () => {
  test('registry: 19 cp111 binds the immediately preceding manifest slot, CP-106 18', () => {
    expect(FILE_LAYOUT_MIGRATION_VERSION).toBe(19);
    expect(FILE_LAYOUT_PREDECESSOR_VERSION).toBe(VECTOR_PROVENANCE_MIGRATION_VERSION);
    expect(FILE_LAYOUT_PREDECESSOR_NAME).toBe(VECTOR_PROVENANCE_MIGRATION_NAME);
    const manifest = getMigrationManifest(), at = manifest.findIndex(m => m.version === FILE_LAYOUT_MIGRATION_VERSION);
    expect(manifest[at]).toEqual({ version: 19, name: 'cp111_file_layout_scope' });
    expect(manifest[at - 1]).toEqual({ version: FILE_LAYOUT_PREDECESSOR_VERSION, name: FILE_LAYOUT_PREDECESSOR_NAME });
  });
  test('fresh migration2 tolerates additive source columns and the run reaches genuine 19 after 18', () => {
    const db = new Database(':memory:'); try {
      const run = runMigrations(db);
      expect(run.success).toBeTrue(); expect(run.applied).toContain(2); expect(run.applied).toContain(18);
      expect(run.applied.indexOf(19)).toBeGreaterThan(run.applied.indexOf(18));
      expect(db.query<{ name: string }, []>('SELECT name FROM schema_migrations WHERE version=19').get()!.name)
        .toBe('cp111_file_layout_scope');
      // CP113 now follows this migration; CP111's ordering/identity invariant does not forbid later slots.
    } finally { db.close(); }
  });
  test('DDL additive/idempotent and explicit predecessor refusal', () => {
    const db = fixture();
    try {
      applyFileLayoutSchema(db); expect(missingFileLayoutGuards(db)).toEqual([]);
      expect(fileLayoutPredecessorConflict(db)).toContain("18 'cp106_vector_provenance'");
      expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM schema_migrations').get()!.n).toBe(0);
    } finally { db.close(); }
  });
  test('a foreign stamp at 18 refuses 19; a stamp above 19 without 19 refuses before any migration', () => {
    const foreign = new Database(':memory:'); const skipped = new Database(':memory:');
    try {
      expect(runMigrations(foreign).success).toBeTrue();
      foreign.exec("DELETE FROM schema_migrations WHERE version>=18; INSERT INTO schema_migrations(version,name) VALUES (18,'other_18')");
      expect(fileLayoutPredecessorConflict(foreign)).toContain('CP111_PREDECESSOR_MISSING_OR_FOREIGN');
      expect(runMigrations(skipped).success).toBeTrue();
      skipped.exec("DELETE FROM schema_migrations WHERE version>=19; INSERT INTO schema_migrations(version,name) VALUES (20,'foreign_later_build')");
      const refused = runMigrations(skipped);
      expect(refused.success).toBeFalse(); expect(refused.error).toContain('CP111_MIGRATION_STAMP_MISSING');
    } finally { foreign.close(); skipped.close(); }
  });
  test('same-policy windows join; ordinary attachments do not renew generations', () => {
    const db = fixture(); try {
      initialiseFileSourceReadiness(db);
      const scope = new FileScope(); const a = attachFileProducer(db, scope, { startup: true });
      expect(attachFileProducer(db, scope, { startup: true })).toEqual(a);
      expect(publishFileSourceReady(db, a)).toBeFalse(); // enumeration has not happened
      publishFileSourceScan(db, a, scan); expect(publishFileSourceReady(db, a)).toBeTrue();
      expect(attachFileProducer(db, scope)).toEqual(a);
      expect(fileSourceState(db).state).toBe('ready');
    } finally { db.close(); }
  });
  test('new-start policy wins; older writer and publication stand down', () => {
    const db = fixture(); try {
      const aScope = new FileScope(); const a = attachFileProducer(db, aScope, { startup: true });
      const b = attachFileProducer(db, new FileScope({ file_scope_allow_patterns: ['**'] }), { startup: true });
      expect(b.layout_generation).toBe(a.layout_generation + 1); expect(b.scope_generation).toBe(a.scope_generation + 1);
      expect(fileProducerMatches(db, a)).toBeFalse(); expect(publishFileSourceScan(db, a, scan)).toBeFalse();
      expect(() => attachFileProducer(db, aScope)).toThrow('STALE_FILE_PRODUCER');
    } finally { db.close(); }
  });
  test('reset retains first-reconciled history and renews only at next structural start', () => {
    const db = fixture(); try {
      const scope = new FileScope(), a = attachFileProducer(db, scope, { startup: true });
      publishFileSourceScan(db, a, scan); publishFileSourceReady(db, a); resetFileSourceReadiness(db, 'restore');
      const reset = fileSourceState(db); expect(reset.first_reconciled).toBeTrue(); expect(reset.layout_generation).toBe(a.layout_generation);
      expect(attachFileProducer(db, scope, { startup: true }).layout_generation).toBe(a.layout_generation + 1);
    } finally { db.close(); }
  });
  for (const error of ['plain legacy error', '{}', '{"v":1}', null]) test(`unconverted work is not ready: ${error}`, () => {
    const db = fixture(); try {
      const a = attachFileProducer(db, new FileScope(), { startup: true }); manifest(db, a.scope_generation, error);
      publishFileSourceScan(db, a, scan); expect(publishFileSourceReady(db, a)).toBeFalse();
      expect(fileSourceState(db).first_reconciled).toBeFalse();
    } finally { db.close(); }
  });
  test('known exceptions settle but no valid nonblank source is error, not ready-empty', () => {
    const db = fixture(); try {
      const a = attachFileProducer(db, new FileScope(), { startup: true });
      manifest(db, a.scope_generation, JSON.stringify({ v: 1, kind: 'decode', policy: a.policy_fingerprint, revision: 1, code: 'nul_char' }));
      publishFileSourceScan(db, a, scan); expect(publishFileSourceReady(db, a)).toBeFalse();
      expect(fileSourceState(db).state).toBe('error');
    } finally { db.close(); }
  });
  test('unknown subtree is not numeric zero and prevents automatic bound', () => {
    const db = fixture(); try {
      const a = attachFileProducer(db, new FileScope(), { startup: true });
      publishFileSourceScan(db, a, { ...scan, unresolved: [{ path: 'unreadable', code: 'EACCES' }] });
      publishFileSourceReady(db, a); const view = fileSourceState(db);
      expect(view.unresolved_scopes).toBe(1); expect(view.exception_bound_ok).toBeFalse();
    } finally { db.close(); }
  });
  test('source mutation downgrades; same-value/stat/status writes do not; fenced recertification does', () => {
    const db = fixture(); try {
      const id = manifest(db);
      db.query(`UPDATE project_file_manifest SET layout_version=2,source_revision=source_revision+1 WHERE id=?`).run(id);
      db.query('UPDATE project_file_manifest SET file_mtime=3,index_status=\'indexed\' WHERE id=?').run(id);
      expect(db.query<{ layout_version: number }, [number]>('SELECT layout_version FROM project_file_manifest WHERE id=?').get(id)!.layout_version).toBe(2);
      db.query('UPDATE project_file_manifest SET file_hash=file_hash,write_authority=write_authority WHERE id=?').run(id);
      expect(db.query<{ layout_version: number }, [number]>('SELECT layout_version FROM project_file_manifest WHERE id=?').get(id)!.layout_version).toBe(2);
      db.query("UPDATE project_file_manifest SET write_authority='user_authored' WHERE id=?").run(id);
      expect(db.query<{ layout_version: number }, [number]>('SELECT layout_version FROM project_file_manifest WHERE id=?').get(id)!.layout_version).toBe(0);
      db.query(`UPDATE project_file_manifest SET layout_version=2,source_revision=source_revision+1 WHERE id=?`).run(id);
      db.query(`INSERT INTO project_files(file_id,section_key,section_hash,chunk_index,chunk_content,source_start_utf16,source_end_utf16)
        VALUES(?,'key','hash',0,'a',0,1)`).run(id);
      expect(db.query<{ layout_version: number }, [number]>('SELECT layout_version FROM project_file_manifest WHERE id=?').get(id)!.layout_version).toBe(0);
      expect(() => db.query(`UPDATE project_files SET source_end_utf16=NULL WHERE file_id=?`).run(id)).toThrow();
    } finally { db.close(); }
  });
});

describe('CP111 policy is explicit, reversible and model/root-free', () => {
  test('defaults discriminate authored/report/first-party from raw and transport', () => {
    const s = new FileScope();
    for (const path of ['sams/docs/guide.md', 'Artifacts_Agents/evidence/a/report.md', 'stdout-guide.md', 'mystdoutnotes.txt']) expect(s.classify(path).selected).toBeTrue();
    for (const path of ['a/raw/report.md', 'x/test-output.txt', 'build_stdout.txt']) expect(s.classify(path).selected).toBeFalse();
  });
  // Release item L, K-06: the evidence/oc-migrations run-output glob is a DTD convention, kept in DTD's home sams.json.
  test('the DTD run-output glob is not a public default; DTD\'s home layer excludes it, an ordinary report beside it stays', () => {
    expect(new FileScope().classify('x/evidence/cp/runs/1/a.txt').selected).toBeTrue();
    const dtd = new FileScope({ file_scope_exclude_patterns: ['**/tui-captures/**', '**/{evidence,oc-migrations}/**/runs/**/*.txt'] });
    expect(dtd.classify('x/evidence/cp/runs/1/a.txt').selected).toBeFalse();
    expect(dtd.classify('x/oc-migrations/v/runs/2/b.txt').selected).toBeFalse();
    expect(dtd.classify('x/evidence/cp/report.md').selected).toBeTrue();
    expect(dtd.classify('x/evidence/cp/runs/1/notes.md').selected).toBeTrue();
  });
  test('allow all never bypasses hard/name/include guards', () => {
    const s = new FileScope({ file_scope_allow_patterns: ['**'] });
    expect(s.classify('raw/report.md').selected).toBeTrue();
    for (const path of ['.env.local/doc.md', 'x/foo.ENV/doc.md', 'x/a.db', '../outside.md', 'node_modules/a.md', 'a.json']) expect(s.classify(path).selected).toBeFalse();
  });
  test('code opt-in and explicit project reference scope', () => {
    expect(new FileScope().classify('a.ts').selected).toBeFalse();
    expect(new FileScope({ file_index_code_extensions: ['.ts'] }).classify('a.ts').selected).toBeTrue();
    expect(new FileScope({ file_scope_exclude_patterns: ['hindsight/**'] }).classify('hindsight/README.md').selected).toBeFalse();
  });
  test('fingerprint preserves meaningful priority, ignores set order and owns immutable config', () => {
    const input = ['x/**', 'y/**']; const a = new FileScope({ file_exclude_patterns: input }); input.push('z/**');
    expect(a.fingerprint).toBe(new FileScope({ file_exclude_patterns: ['y/**', 'x/**'] }).fingerprint);
    expect(a.classify('z/a.md').selected).toBeTrue();
    expect(new FileScope({ file_authority_patterns: { user_authored: ['a/**'], project: ['**'] } }).fingerprint)
      .not.toBe(new FileScope({ file_authority_patterns: { project: ['**'], user_authored: ['a/**'] } }).fingerprint);
    expect(() => a.config.file_include_patterns.push('**')).toThrow();
  });
});
