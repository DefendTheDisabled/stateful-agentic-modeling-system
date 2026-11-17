/** CP-ocp-112 step 10c: a changed hard-exclusion policy retires already indexed payloads at startup. */
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync, writeFileSync, type FSWatcher } from 'node:fs';
import { dirname, join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { releaseSingleFlightOwner } from '../../src/core/single-flight-registry.js';
import { FileScope } from '../../src/files/scope.js';
import { executeFileSearch } from '../../src/files/search.js';
import { readFileSourceReceipt } from '../../src/files/source-state.js';
import { runFileIndexStartup } from '../../src/files/startup.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

for (const dataPath of ['Artifacts_Data/payload.md', 'nested/Artifacts_Data/payload.md']) {
  test(`startup removes ${dataPath} once as hard_exclusion, not the root Artifacts_Data.md index`, async () => {
    const root = createIsolatedTestDir('cp107-data-policy-');
    const db = new Database(':memory:');
    let starts = 0;
    let closes = 0;
    try {
      applySchema(db); db.exec('PRAGMA foreign_keys=ON');
      mkdirSync(dirname(join(root, dataPath)), { recursive: true });
      writeFileSync(join(root, dataPath), '# Stored payload\nquartzneedle payload text.\n');
      writeFileSync(join(root, 'Artifacts_Data.md'), '# Data index\nquartzneedle retained index.\n');
      const beforeScope = new FileScope();
      const afterScope = new FileScope({ file_exclude_patterns: ['**/Artifacts_Data/**'] });
      expect(beforeScope.classify(dataPath).selected).toBe(true);
      expect(afterScope.classify(dataPath)).toMatchObject({ selected: false, reason: 'hard_exclusion' });
      expect(afterScope.classify('Artifacts_Data.md').selected).toBe(true);
      expect(afterScope.fingerprint).not.toBe(beforeScope.fingerprint);

      const activate = async (scope: FileScope, afterScan?: () => void) => {
        const abort = new AbortController();
        const owner = `${root}:${++starts}`;
        try {
          expect(await runFileIndexStartup({ db, projectPath: root, config: scope.config,
            embeddingProvider: null, vecAvailable: false, owner, signal: abort.signal, setWatcher() {},
            // This tests the real startup/reconcile/flush path, not OS notification delivery.
            watchFiles: () => ({ close() { closes++; } }) as FSWatcher,
            async yieldTurn(at) { if (at === 'after_scan') afterScan?.(); },
          })).toBe('completed');
        } finally { abort.abort(); releaseSingleFlightOwner(owner); }
      };
      const search = (scope: FileScope) => executeFileSearch(db, { query: 'quartzneedle' }, null,
        { project_id: 'cp107', root }, null, { ...CONFIG_DEFAULTS, ...scope.config }).results.map(row => row.file_path).sort();
      const count = (table: 'project_file_manifest' | 'project_files', path: string) => table === 'project_file_manifest'
        ? db.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM project_file_manifest WHERE file_path=?').get(path)!.n
        : db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM project_files f
            JOIN project_file_manifest m ON m.id=f.file_id WHERE m.file_path=?`).get(path)!.n;

      await activate(beforeScope);
      const original = readFileSourceReceipt(db)!;
      expect(original.state).toBe('ready');
      expect(search(beforeScope)).toEqual(['Artifacts_Data.md', dataPath].sort());
      expect(count('project_file_manifest', dataPath)).toBe(1);
      const removedChunks = count('project_files', dataPath);
      const keptChunks = count('project_files', 'Artifacts_Data.md');
      expect(removedChunks).toBeGreaterThan(0); expect(keptChunks).toBeGreaterThan(0);
      const changes: string[] = [];

      await activate(afterScope, () => {
        const receipt = readFileSourceReceipt(db)!;
        expect(receipt).toMatchObject({ state: 'reconciling', reason: 'policy_or_layout',
          layout_generation: original.layout_generation + 1, scope_generation: original.scope_generation + 1,
          policy_fingerprint: afterScope.fingerprint });
        changes.push(receipt.reason!);
      });
      const changed = readFileSourceReceipt(db)!;
      expect(changed.state).toBe('ready');
      expect(changed.removed_from_index).toEqual({ manifests: 1, chunks: removedChunks,
        by_reason: { hard_exclusion: { manifests: 1, chunks: removedChunks } } });
      expect(count('project_file_manifest', dataPath)).toBe(0);
      expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM project_files').get()!.n).toBe(keptChunks);
      expect(search(afterScope)).toEqual(['Artifacts_Data.md']);
      expect(count('project_file_manifest', 'Artifacts_Data.md')).toBe(1);
      expect(existsSync(join(root, dataPath))).toBe(true); // index removal must not delete the source

      // A further same-policy activation joins the generation, rather than starting another structural reconcile.
      await activate(afterScope, () => {
        const receipt = readFileSourceReceipt(db)!;
        expect(receipt.state).toBe('ready');
        expect(receipt.layout_generation).toBe(changed.layout_generation);
        expect(receipt.scope_generation).toBe(changed.scope_generation);
        if (receipt.reason === 'policy_or_layout') changes.push(receipt.reason);
      });
      expect(changes).toEqual(['policy_or_layout']);
      expect(search(afterScope)).toEqual(['Artifacts_Data.md']);
      expect(closes).toBe(starts);
    } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
  });
}
