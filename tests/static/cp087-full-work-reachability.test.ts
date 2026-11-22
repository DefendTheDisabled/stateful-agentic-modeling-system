/**
 * CP-stm-087 director ruling 3 / gate (f) "full work zero on startup/tool/target/read paths": the word-match index's full
 * build and maintenance job are reachable ONLY from the external CLI. None of the served plugin entry points or the
 * search Worker reaches that job; the drain and installer remain at their controlled call sites.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T19:20-05:00
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { computeClosure, sourcePath, PACKAGE_ROOT } from '../fixtures/import-closure.js';

const JOB = 'src/lifecycle/coverage-maintenance-job.ts';
const SRC = join(PACKAGE_ROOT, 'src');
function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? (name === 'templates' ? [] : files(path)) : path.endsWith('.ts') ? [path] : [];
  });
}
const sources = files(SRC).map(path => ({ path: path.slice(PACKAGE_ROOT.length).replaceAll('\\', '/').replace(/^\/+/, ''), text: readFileSync(path, 'utf8') }));
const users = (name: string) => sources.filter(s => new RegExp(`\\b${name}\\b`).test(s.text)).map(s => s.path).sort();

describe('CP-087 full index work is external-CLI only', () => {
  test('positive control: the CLI closure reaches the job module (the walk is real)', () => {
    const cli = computeClosure([join(PACKAGE_ROOT, 'scripts/apply-migrations.ts')]);
    expect(cli.unresolvable).toEqual([]);
    expect(cli.files).toContain(JOB);
  });

  test('the native entry points and Worker never reach the job module, statically or dynamically', () => {
    for (const [root, witness] of [
      ['server.ts', 'src/host/v2/server.ts'], ['rpc.ts', 'src/host/v2/rpc.ts'], ['tui.ts', 'src/host/v2/tui.ts'],
      ['src/host/v2/search-reader-worker.ts', 'src/host/v2/search-reader-worker.ts'],
    ]) {
      const closure = computeClosure([sourcePath(root)]);
      expect({ root, unresolvable: closure.unresolvable }).toEqual({ root, unresolvable: [] });
      expect({ root, reaches: closure.files.includes(JOB) }).toEqual({ root, reaches: false });
      expect(closure.files).toContain(witness);
    }
  });

  test('drain and installer are referenced only where the design puts them', () => {
    expect(users('drainCoverageBatch')).toEqual([JOB, 'src/write/search-coverage-maintenance.ts']);
    expect(users('installSearchCoverage')).toEqual(['src/core/migrations.ts', 'src/core/search-coverage-schema.ts', JOB]);
    expect(users('uninstallSearchCoverage')).toEqual(['src/core/search-coverage-schema.ts', JOB]);
    expect(users('runCoverageAction')).toEqual([JOB]);
  });
});
