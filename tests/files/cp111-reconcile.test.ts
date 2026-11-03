import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applySchema } from '../../src/core/schema.js';
import { FileScope } from '../../src/files/scope.js';
import { planFileSourceReconciliation, processFileSourcePlan } from '../../src/files/reconcile.js';
import { cleanupFileSourceFamilies } from '../../src/files/indexer.js';
import { fileSourceState, publishFileSourceReady } from '../../src/files/source-state.js';
import { runFileIndexStartup, type FileIndexYieldPoint } from '../../src/files/startup.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cp111-reconcile-')), db = new Database(':memory:'); applySchema(db);
  const put = (path: string, text: string) => { const parts = path.split('/'); parts.pop(); if (parts.length) mkdirSync(join(root, ...parts), { recursive: true }); writeFileSync(join(root, path), text); };
  return { root, db, put };
}
test('initial pending denominator includes new files; stop-afterK is not ready; same generation resumes', async () => {
  const x = fixture(); try {
    x.put('a.md', '# A\nalpha\n'); x.put('b.md', '# B\nbeta\n');
    const scope = new FileScope(), first = await planFileSourceReconciliation(x.db, x.root, scope);
    expect(fileSourceState(x.db).pending_files).toBe(2);
    expect(await processFileSourcePlan(x.db, x.root, first, { stopAfter: 1 })).toMatchObject({ processed: 1, interrupted: true });
    expect(publishFileSourceReady(x.db, first.producer)).toBeFalse(); expect(fileSourceState(x.db).first_reconciled).toBeFalse();
    const next = await planFileSourceReconciliation(x.db, x.root, scope);
    expect(next.producer).toEqual(first.producer); expect(next.paths).toHaveLength(1);
    await processFileSourcePlan(x.db, x.root, next); cleanupFileSourceFamilies(x.db);
    expect(publishFileSourceReady(x.db, next.producer)).toBeTrue(); expect(fileSourceState(x.db).current_chunks).toBe(2);
  } finally { x.db.close(); }
});
test('soft pruning is distinct from observed exclusions and allow reopens a descendant', async () => {
  const x = fixture(); try {
    x.put('raw/a.md', 'kept only by allow'); x.put('report.md', '# report'); x.put('test-output.txt', 'transport');
    const plan = await planFileSourceReconciliation(x.db, x.root, new FileScope());
    expect(plan.paths).toEqual(['report.md']); expect(plan.pruned_dirs.soft_scope).toBe(1);
    expect(plan.excluded_files_observed.soft_scope).toBe(1);
    const allowed = await planFileSourceReconciliation(x.db, x.root, new FileScope({ file_scope_allow_patterns: ['raw/a.md'] }));
    expect(allowed.paths).toContain('raw/a.md'); expect(allowed.pruned_dirs.soft_scope).toBeUndefined();
  } finally { x.db.close(); }
});
test('authority restamp precedes content; unchanged inputs/IDs remain and ordinary startup does not renew generation', async () => {
  const x = fixture(); try {
    x.put('a.md', '# A\ncontent\n'); const first = await planFileSourceReconciliation(x.db, x.root, new FileScope());
    await processFileSourcePlan(x.db, x.root, first); publishFileSourceReady(x.db, first.producer);
    const id = x.db.query<{ id: number }, []>('SELECT id FROM project_files').get()!.id;
    const changed = await planFileSourceReconciliation(x.db, x.root, new FileScope({ file_authority_patterns: { user_authored: ['**'] } }));
    expect(changed.paths).toHaveLength(0);
    expect(x.db.query<{ write_authority: string }, []>('SELECT write_authority FROM project_file_manifest').get()!.write_authority).toBe('user_authored');
    publishFileSourceReady(x.db, changed.producer); const again = await planFileSourceReconciliation(x.db, x.root, changed.scope);
    expect(again.producer).toEqual(changed.producer); expect(x.db.query<{ id: number }, []>('SELECT id FROM project_files').get()!.id).toBe(id);
  } finally { x.db.close(); }
});
test('unreadable subtree is not deletion and unknown size cannot pass switch bound', async () => {
  const x = fixture(); try {
    x.put('hidden/a.md', '# A\nlast good\n'); x.put('b.md', '# B\nvisible\n');
    const scope = new FileScope(), first = await planFileSourceReconciliation(x.db, x.root, scope);
    await processFileSourcePlan(x.db, x.root, first); publishFileSourceReady(x.db, first.producer);
    const count = x.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM project_files').get()!.n;
    const plan = await planFileSourceReconciliation(x.db, x.root, scope, { readDirectory(path) {
      if (path.endsWith('hidden')) throw Object.assign(new Error('test access'), { code: 'EACCES' });
      return readdirSync(path, { withFileTypes: true });
    } });
    await processFileSourcePlan(x.db, x.root, plan); publishFileSourceReady(x.db, plan.producer);
    expect(x.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM project_files').get()!.n).toBe(count);
    expect(fileSourceState(x.db).unresolved_scopes).toBe(1); expect(fileSourceState(x.db).exception_bound_ok).toBeFalse();
  } finally { x.db.close(); }
});
for (const point of ['after_scan', 'after_watcher_start', 'after_flush'] as FileIndexYieldPoint[]) test(`startup dispose at ${point} stops watcher and does not use a closed DB`, async () => {
  const x = fixture(); const abort = new AbortController(); let watcher: unknown = null;
  try {
    x.put('a.md', '# A\ncontent\n'); const scope = new FileScope();
    const outcome = await runFileIndexStartup({ db: x.db, projectPath: x.root, config: scope.config, embeddingProvider: null,
      vecAvailable: false, owner: x.root, signal: abort.signal, setWatcher(value) { watcher = value; },
      async yieldTurn(at) { if (at === point) abort.abort(); } });
    expect(outcome).toBe('disposed'); expect(watcher).toBeNull();
  } finally { abort.abort(); x.db.close(); }
  await new Promise(resolve => setTimeout(resolve, 5));
});
