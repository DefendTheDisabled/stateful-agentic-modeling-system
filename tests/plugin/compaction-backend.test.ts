/**
 * CP-061 Partition D — deployed-shape compaction backend selection.
 *
 * The production compaction template cannot import the SAMS source tree after
 * installation. These tests copy that exact template to a disposable deployed
 * path, append test-only exports there, and exercise both the resolver and the
 * real plugin hook against temporary project/SQLite fixtures.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  clearAllSamsRuntimeReadiness,
  clearSamsRuntimeReadiness,
  publishSamsRuntimeReadiness,
} from '../../src/plugin/runtime-readiness.js';

const TEMPLATE = join(import.meta.dir, '..', '..', 'src', 'templates', 'plugin', 'acf-compaction.ts');

type Backend = 'sams' | 'legacy' | 'diagnostic' | 'neutral';
type TemplateModule = {
  ACFCompactionPlugin: (input: any) => Promise<Record<string, (...args: any[]) => any>>;
  __testResolveCompactionBackend: (directory?: string, worktree?: string) => Backend;
  __testShouldApplyACFCompactionHook: (directory?: string, worktree?: string) => boolean;
};

let testRoot = '';

function makeDir(name: string): string {
  const path = join(testRoot, name);
  mkdirSync(path, { recursive: true });
  return path;
}

function writeLifecycleDb(root: string, status: string | null): string {
  const stateDir = join(root, '.state');
  mkdirSync(stateDir, { recursive: true });
  const dbPath = join(stateDir, 'sams.db');
  const db = new Database(dbPath, { create: true });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT)');
  if (status !== null) {
    db.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('migration_status', status);
  }
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  return dbPath;
}

function writeClosedWalLifecycleDb(root: string, status: string): string {
  const stateDir = join(root, '.state');
  mkdirSync(stateDir, { recursive: true });
  const dbPath = join(stateDir, 'sams.db');
  const script = `
    import { Database } from 'bun:sqlite';
    const db = new Database(${JSON.stringify(dbPath)}, { create: true });
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)')
      .run('migration_status', ${JSON.stringify(status)});
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
  `;
  const result = Bun.spawnSync({
    cmd: [process.execPath, '-e', script],
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(`closed WAL fixture failed: ${result.stderr.toString()}`);
  }
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  return dbPath;
}

async function loadTemplate(): Promise<TemplateModule> {
  const deployedDir = makeDir(`deployed-${Math.random().toString(36).slice(2)}`);
  const deployedPath = join(deployedDir, 'acf-compaction.ts');
  const source = readFileSync(TEMPLATE, 'utf8');
  writeFileSync(
    deployedPath,
    `${source}\nexport {\n  resolveCompactionBackend as __testResolveCompactionBackend,\n  shouldApplyACFCompactionHook as __testShouldApplyACFCompactionHook,\n};\n`,
    'utf8',
  );
  return await import(`${pathToFileURL(deployedPath).href}?test=${Date.now()}-${Math.random()}`) as TemplateModule;
}

function fakeClient(agent = 'build') {
  return {
    app: { log: async () => ({}) },
    session: {
      messages: async () => ({
        data: [{ info: { role: 'user', agent }, parts: [] }],
      }),
    },
  };
}

async function compactPrompt(
  mod: TemplateModule,
  root: string,
  agent = 'build',
  initialPrompt = 'OPEN_CODE_DEFAULT',
): Promise<string> {
  const hooks = await mod.ACFCompactionPlugin({
    directory: root,
    worktree: '/',
    client: fakeClient(agent),
  });
  const output = { context: [] as string[], prompt: initialPrompt };
  await hooks['experimental.session.compacting']({ sessionID: `ses-${Math.random()}` }, output);
  return output.prompt;
}

beforeEach(() => {
  testRoot = join(tmpdir(), `sams-compaction-backend-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testRoot, { recursive: true });
  clearAllSamsRuntimeReadiness();
});

afterEach(() => {
  clearAllSamsRuntimeReadiness();
  // Bun keeps dynamically imported TypeScript modules open on Windows until
  // process exit. Cleanup is best-effort; every fixture remains under OS temp.
  try {
    if (testRoot && existsSync(testRoot)) rmSync(testRoot, { recursive: true, force: true });
  } catch { /* imported temp module may still be locked */ }
});

describe('deployed compaction backend resolver', () => {
  test('positive control: exact adopted + same-root readiness selects SAMS-aware continuation', async () => {
    const mod = await loadTemplate();
    const root = makeDir('adopted-ready');
    writeLifecycleDb(root, 'adopted');
    publishSamsRuntimeReadiness(root);

    expect(mod.__testShouldApplyACFCompactionHook(root, '/')).toBe(true);
    expect(mod.__testResolveCompactionBackend(root, '/')).toBe('sams');
    expect(await compactPrompt(mod, root)).toContain('SAMS will automatically re-inject project state');
  });

  test('DB existence and exact adopted without readiness never select SAMS', async () => {
    const mod = await loadTemplate();
    const root = makeDir('adopted-not-ready');
    writeLifecycleDb(root, 'adopted');

    expect(mod.__testResolveCompactionBackend(root, '/')).toBe('neutral');
    expect(await compactPrompt(mod, root)).toContain('Do not create markdown state files');
  });

  test('all non-exact lifecycle values fail closed even when a readiness marker remains', async () => {
    const mod = await loadTemplate();
    const statuses: Array<string | null> = [
      'not_started', 'in_progress', 'opted_out', 'verified',
      '"adopted"', "'adopted'", ' adopted ', 'unknown', '', null,
    ];

    for (const [i, status] of statuses.entries()) {
      const root = makeDir(`negative-${i}`);
      writeLifecycleDb(root, status);
      publishSamsRuntimeReadiness(root);
      expect(mod.__testResolveCompactionBackend(root, '/')).toBe('neutral');
    }
  });

  test('readiness is root-isolated and clear immediately removes selection evidence', async () => {
    const mod = await loadTemplate();
    const rootA = makeDir('root-a');
    const rootB = makeDir('root-b');
    writeLifecycleDb(rootA, 'adopted');
    writeLifecycleDb(rootB, 'adopted');
    publishSamsRuntimeReadiness(rootA);

    expect(mod.__testResolveCompactionBackend(rootA, '/')).toBe('sams');
    expect(mod.__testResolveCompactionBackend(rootB, '/')).toBe('neutral');
    clearSamsRuntimeReadiness(rootA);
    expect(mod.__testResolveCompactionBackend(rootA, '/')).toBe('neutral');
  });

  test('legacy files route through state-manager markdown_legacy continuation only while non-adopted', async () => {
    const mod = await loadTemplate();
    const legacy = makeDir('legacy');
    writeLifecycleDb(legacy, 'in_progress');
    writeFileSync(join(legacy, 'project-state.md'), '# Legacy state\n');

    expect(mod.__testResolveCompactionBackend(legacy, '/')).toBe('legacy');
    const prompt = await compactPrompt(mod, legacy);
    expect(prompt).toContain('state-manager');
    expect(prompt).toContain('markdown_legacy');

    const adoptedFrozen = makeDir('adopted-frozen-markdown');
    writeLifecycleDb(adoptedFrozen, 'adopted');
    writeFileSync(join(adoptedFrozen, 'project-state.md'), '# Frozen legacy state\n');
    expect(mod.__testResolveCompactionBackend(adoptedFrozen, '/')).toBe('neutral');
  });

  test('missing, malformed, and unreadable DBs choose legacy only from explicit legacy-file presence', async () => {
    const mod = await loadTemplate();

    const noDbLegacy = makeDir('no-db-legacy');
    writeFileSync(join(noDbLegacy, 'project-state.md'), '# Legacy\n');
    expect(mod.__testResolveCompactionBackend(noDbLegacy, '/')).toBe('legacy');

    const badDbLegacy = makeDir('bad-db-legacy');
    mkdirSync(join(badDbLegacy, '.state'), { recursive: true });
    writeFileSync(join(badDbLegacy, '.state', 'sams.db'), 'not sqlite');
    writeFileSync(join(badDbLegacy, 'working-model.md'), '# Legacy working model\n');
    expect(mod.__testResolveCompactionBackend(badDbLegacy, '/')).toBe('diagnostic');
    const diagnostic = await compactPrompt(mod, badDbLegacy);
    expect(diagnostic).toContain('diagnose lifecycle authority');
    expect(diagnostic).toContain('markdown_emergency');

    const missingStatusLegacy = makeDir('missing-status-legacy');
    writeLifecycleDb(missingStatusLegacy, null);
    writeFileSync(join(missingStatusLegacy, 'project-state.md'), '# Frozen or legacy evidence\n');
    expect(mod.__testResolveCompactionBackend(missingStatusLegacy, '/')).toBe('diagnostic');

    for (const [name, status] of [['quoted-status', '"adopted"'], ['opted-out', 'opted_out']] as const) {
      const ambiguous = makeDir(name);
      writeLifecycleDb(ambiguous, status);
      writeFileSync(join(ambiguous, 'agent-state.md'), '# Legacy evidence\n');
      expect(mod.__testResolveCompactionBackend(ambiguous, '/')).toBe('diagnostic');
    }

    const onboarding = makeDir('onboarding-no-legacy');
    writeFileSync(join(onboarding, 'sams.json'), '{"hook_enabled":false}\n');
    expect(mod.__testResolveCompactionBackend(onboarding, '/')).toBe('neutral');
    expect(await compactPrompt(mod, onboarding)).toContain('Do not create markdown state files');
  });

  test('state_source compatibility metadata never selects SAMS', async () => {
    const mod = await loadTemplate();
    const root = makeDir('state-source-only');
    const dbPath = writeLifecycleDb(root, 'not_started');
    const db = new Database(dbPath);
    db.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('state_source', 'sams');
    db.close();
    publishSamsRuntimeReadiness(root);

    expect(mod.__testResolveCompactionBackend(root, '/')).toBe('neutral');
  });

  test('read-only/query-only lifecycle probe creates no DB, WAL, SHM, or journal sidecar', async () => {
    const mod = await loadTemplate();
    const root = makeDir('sidecar-proof');
    writeClosedWalLifecycleDb(root, 'adopted');
    // Model a closed WAL-mode database whose checkpoint sidecars have been
    // cleaned up.  The resolver must inspect the main database without
    // recreating either sidecar.
    publishSamsRuntimeReadiness(root);
    const stateDir = join(root, '.state');
    const beforeBytes = readFileSync(join(stateDir, 'sams.db'));
    const before = readdirSync(stateDir).sort();

    expect(beforeBytes[18]).toBe(2);
    expect(beforeBytes[19]).toBe(2);
    expect(mod.__testResolveCompactionBackend(root, '/')).toBe('sams');
    expect(readdirSync(stateDir).sort()).toEqual(before);
    expect(readFileSync(join(stateDir, 'sams.db'))).toEqual(beforeBytes);
    expect(before).toEqual(['sams.db']);
  });

  test('live WAL status is observed through existing sidecars without creating new files', async () => {
    const mod = await loadTemplate();
    const root = makeDir('live-wal-proof');
    const stateDir = join(root, '.state');
    mkdirSync(stateDir, { recursive: true });
    const dbPath = join(stateDir, 'sams.db');
    const writer = new Database(dbPath, { create: true });
    try {
      writer.exec('PRAGMA journal_mode = WAL');
      writer.exec('CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT)');
      writer.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('migration_status', 'adopted');
      publishSamsRuntimeReadiness(root);
      const before = readdirSync(stateDir).sort();
      expect(before).toContain('sams.db-wal');
      expect(before).toContain('sams.db-shm');

      expect(mod.__testResolveCompactionBackend(root, '/')).toBe('sams');
      expect(readdirSync(stateDir).sort()).toEqual(before);
    } finally {
      writer.close();
    }
  });

  test('rollback journal and incomplete WAL topology fail closed without creating files', async () => {
    const mod = await loadTemplate();

    const journalRoot = makeDir('rollback-journal-proof');
    const journalDb = writeClosedWalLifecycleDb(journalRoot, 'adopted');
    writeFileSync(`${journalDb}-journal`, 'pending rollback transaction');
    publishSamsRuntimeReadiness(journalRoot);
    const journalStateDir = join(journalRoot, '.state');
    const journalBefore = readdirSync(journalStateDir).sort();
    expect(mod.__testResolveCompactionBackend(journalRoot, '/')).toBe('neutral');
    writeFileSync(join(journalRoot, 'project-state.md'), '# Frozen evidence\n');
    expect(mod.__testResolveCompactionBackend(journalRoot, '/')).toBe('diagnostic');
    expect(readdirSync(journalStateDir).sort()).toEqual(journalBefore);

    const walOnlyRoot = makeDir('wal-without-shm-proof');
    const walOnlyDb = writeClosedWalLifecycleDb(walOnlyRoot, 'adopted');
    writeFileSync(`${walOnlyDb}-wal`, 'incomplete WAL topology');
    writeFileSync(join(walOnlyRoot, 'agent-state.md'), '# Legacy evidence\n');
    publishSamsRuntimeReadiness(walOnlyRoot);
    const walOnlyStateDir = join(walOnlyRoot, '.state');
    const walOnlyBefore = readdirSync(walOnlyStateDir).sort();
    expect(mod.__testResolveCompactionBackend(walOnlyRoot, '/')).toBe('diagnostic');
    expect(readdirSync(walOnlyStateDir).sort()).toEqual(walOnlyBefore);
    expect(existsSync(`${walOnlyDb}-shm`)).toBe(false);
  });

  test('broader applicability gate preserves default OpenCode prompt outside ACF/SAMS scope', async () => {
    const mod = await loadTemplate();
    const root = makeDir('ordinary-project');

    expect(mod.__testShouldApplyACFCompactionHook(root, '/')).toBe(false);
    expect(await compactPrompt(mod, root)).toBe('OPEN_CODE_DEFAULT');
  });

  test('Associate-Fresh remains unanchored regardless of adopted/readiness state', async () => {
    const mod = await loadTemplate();
    const root = makeDir('fresh-agent');
    writeLifecycleDb(root, 'adopted');
    publishSamsRuntimeReadiness(root);

    const prompt = await compactPrompt(mod, root, 'associate-fresh');
    expect(prompt).toContain('FRESH-PERSPECTIVE');
    expect(prompt).not.toContain('SAMS will automatically re-inject project state');
  });
});
