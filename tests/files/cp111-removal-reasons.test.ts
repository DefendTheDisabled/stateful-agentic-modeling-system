import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { applySchema } from '../../src/core/schema.js';
import { FILE_SOURCE_STATE_KEY } from '../../src/core/file-layout-schema.js';
import { FileScope } from '../../src/files/scope.js';
import { planFileSourceReconciliation, processFileSourcePlan } from '../../src/files/reconcile.js';
import { publishFileSourceReady, readFileSourceReceipt } from '../../src/files/source-state.js';
import { fileIndexStatus } from '../../src/read/file-index-status.js';

test('one reconciliation records actual removed manifest/chunk counts by reason in its bounded receipt and status', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cp111-reasons-')), db = new Database(':memory:');
  try {
    applySchema(db); db.exec('PRAGMA foreign_keys=ON');
    for (const [path, text] of Object.entries({ 'kept.md': 'kept', 'raw/excluded.md': 'long words '.repeat(250),
      'no-longer.odd': 'old format', 'gone.md': 'gone', 'blank.md': '  ' })) {
      mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text);
    }
    const first = await planFileSourceReconciliation(db, root, new FileScope({
      file_include_patterns: ['**/*.md', '**/*.odd'], file_scope_allow_patterns: ['**'],
    }));
    await processFileSourcePlan(db, root, first); expect(publishFileSourceReady(db, first.producer)).toBeTrue();
    const before = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM project_files').get()!.n;
    rmSync(join(root, 'gone.md')); rmSync(join(root, 'blank.md'));
    const plan = await planFileSourceReconciliation(db, root, new FileScope());
    const expected = { manifests: 4, chunks: 4, by_reason: {
      soft_scope: { manifests: 1, chunks: 2 }, format: { manifests: 1, chunks: 1 }, missing: { manifests: 2, chunks: 1 },
    } };
    expect(plan.removed_from_index).toEqual(expected);
    expect(before - db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM project_files').get()!.n).toBe(expected.chunks);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM project_file_manifest').get()!.n).toBe(1);
    expect(readFileSourceReceipt(db)!.removed_from_index).toEqual(expected);
    // Status needs neither the source tree nor a write; counts are the sampled receipt, not a recount.
    rmSync(root, { recursive: true, force: true }); db.exec('PRAGMA query_only=ON');
    expect(fileIndexStatus(db).removed_from_index).toEqual(expected);
    const saved = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(FILE_SOURCE_STATE_KEY)!.value;
    for (const path of ['excluded.md', 'no-longer.odd', 'gone.md', 'blank.md']) expect(saved).not.toContain(path);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a stale removal rejected by the existing revision fence is not counted', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cp111-reason-race-')), db = new Database(':memory:');
  try {
    applySchema(db); db.exec('PRAGMA foreign_keys=ON'); writeFileSync(join(root, 'gone.md'), 'last good');
    const first = await planFileSourceReconciliation(db, root, new FileScope());
    await processFileSourcePlan(db, root, first); expect(publishFileSourceReady(db, first.producer)).toBeTrue();
    rmSync(join(root, 'gone.md'));
    class RacingScope extends FileScope {
      override classify(path: string, directory = false) {
        const decision = super.classify(path, directory);
        if (path === 'gone.md') db.exec('UPDATE project_file_manifest SET source_revision=source_revision+1');
        return decision;
      }
    }
    const plan = await planFileSourceReconciliation(db, root, new RacingScope());
    expect(plan.removed_from_index).toEqual({ manifests: 0, chunks: 0, by_reason: {} });
    expect(db.query('SELECT id FROM project_file_manifest').all()).toHaveLength(1);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('an old receipt omits unrecorded reason counts and keeps file_index JSON byte-identical to 444b4a8b', () => {
  const db = new Database(':memory:');
  try {
    applySchema(db);
    db.prepare('INSERT INTO project_meta(key,value) VALUES(?,?)').run(FILE_SOURCE_STATE_KEY, JSON.stringify({
      v: 1, layout_version: 2, layout_generation: 1, scope_generation: 1, policy_fingerprint: 'legacy-receipt',
      state: 'ready', first_reconciled: true, sampled_at: '2026-11-01T00:00:00Z', removed_from_index: { manifests: 3, chunks: 7 },
    }));
    db.exec('PRAGMA query_only=ON');
    const status = fileIndexStatus(db);
    expect(status.removed_from_index).toEqual({ manifests: 3, chunks: 7 });
    // Frozen from the deployed implementation; absence must not turn into fabricated zero counts.
    expect(createHash('sha256').update(JSON.stringify(status)).digest('hex'))
      .toBe('6687019e329c70cba6c0dd8de0aa54ed6af26ebbbf7ad2612d51b7e1d91190e4');
  } finally { db.close(); }
});
