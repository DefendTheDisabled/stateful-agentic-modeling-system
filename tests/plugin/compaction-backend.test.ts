/**
 * CP-061 Partition D lifecycle and sidecar predicates, exercised on the native
 * resolver and native hook instead of the retired deployed template.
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
import type { SessionCompaction } from '@sams/opencode-v2';
import { Activation } from '../../src/host/v2/activation.js';
import { registerCompaction, selectCompactionPrompt } from '../../src/host/v2/compaction.js';
import * as prompts from '../../src/host/v2/compaction-prompts.js';
import { fakeHost } from '../host/v2/fake-host.js';

type Backend = 'sams' | 'legacy' | 'diagnostic' | 'neutral';
const ready = new Set<string>();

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
    cmd: [process.execPath, '--no-env-file', '-e', script],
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

const select = (root: string) => selectCompactionPrompt(root, '/', 'build', path => ready.has(path));
const promptBackends = new Map<string, Backend>([
  [prompts.SAMS_ACF_COMPACTION_PROMPT, 'sams'], [prompts.STANDARD_ACF_COMPACTION_PROMPT, 'legacy'],
  [prompts.DIAGNOSTIC_ACF_COMPACTION_PROMPT, 'diagnostic'], [prompts.NEUTRAL_ACF_COMPACTION_PROMPT, 'neutral'],
]);
function backend(root: string): Backend | undefined {
  const prompt = select(root);
  return prompt === undefined ? undefined : promptBackends.get(prompt);
}

async function compactPrompt(root: string, agent = 'build'): Promise<string> {
  const host = fakeHost(root), activation = new Activation(root);
  activation.ready = ready.has(root);
  const request: SessionCompaction = { sessionID: 'ses_compaction_backend', agent,
    model: { providerID: 'fixture', id: 'fake' }, system: [], messages: [], tail: [], options: {}, tools: {},
    summary: { kind: 'initial', instruction: 'OPEN_CODE_DEFAULT', accept: { lines: ['## Objective'] } } };
  try {
    await registerCompaction(host, activation);
    await host.dispatch('compaction', request);
    return request.summary!.instruction;
  } finally { await activation.cleanup(); }
}

beforeEach(() => {
  testRoot = join(tmpdir(), `sams-compaction-backend-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testRoot, { recursive: true });
  ready.clear();
});

afterEach(() => {
  ready.clear();
  try {
    if (testRoot && existsSync(testRoot)) rmSync(testRoot, { recursive: true, force: true });
  } catch { /* the supervisor still owns this disposable root */ }
});

describe('native compaction backend resolver', () => {
  test('positive control: exact adopted + same-root readiness selects SAMS-aware continuation', async () => {
    const root = makeDir('adopted-ready');
    writeLifecycleDb(root, 'adopted');
    ready.add(root);

    expect(backend(root)).toBe('sams');
    expect(await compactPrompt(root)).toContain('SAMS will automatically re-inject project state');
  });

  test('DB existence and exact adopted without readiness never select SAMS', async () => {
    const root = makeDir('adopted-not-ready');
    writeLifecycleDb(root, 'adopted');

    expect(backend(root)).toBe('neutral');
    expect(await compactPrompt(root)).toContain('Do not create markdown state files');
  });

  test('all non-exact lifecycle values fail closed even when a readiness marker remains', async () => {
    const statuses: Array<string | null> = [
      'not_started', 'in_progress', 'opted_out', 'verified',
      '"adopted"', "'adopted'", ' adopted ', 'unknown', '', null,
    ];

    for (const [i, status] of statuses.entries()) {
      const root = makeDir(`negative-${i}`);
      writeLifecycleDb(root, status);
      ready.add(root);
      expect(backend(root)).toBe('neutral');
    }
  });

  test('readiness is root-isolated and clear immediately removes selection evidence', async () => {
    const rootA = makeDir('root-a');
    const rootB = makeDir('root-b');
    writeLifecycleDb(rootA, 'adopted');
    writeLifecycleDb(rootB, 'adopted');
    ready.add(rootA);

    expect(backend(rootA)).toBe('sams');
    expect(backend(rootB)).toBe('neutral');
    ready.delete(rootA);
    expect(backend(rootA)).toBe('neutral');
  });

  test('legacy files route through state-manager markdown_legacy continuation only while non-adopted', async () => {
    const legacy = makeDir('legacy');
    writeLifecycleDb(legacy, 'in_progress');
    writeFileSync(join(legacy, 'project-state.md'), '# Legacy state\n');

    expect(backend(legacy)).toBe('legacy');
    const prompt = await compactPrompt(legacy);
    expect(prompt).toContain('state-manager');
    expect(prompt).toContain('markdown_legacy');

    const adoptedFrozen = makeDir('adopted-frozen-markdown');
    writeLifecycleDb(adoptedFrozen, 'adopted');
    writeFileSync(join(adoptedFrozen, 'project-state.md'), '# Frozen legacy state\n');
    expect(backend(adoptedFrozen)).toBe('neutral');
  });

  test('missing, malformed, and unreadable DBs choose legacy only from explicit legacy-file presence', async () => {
    const noDbLegacy = makeDir('no-db-legacy');
    writeFileSync(join(noDbLegacy, 'project-state.md'), '# Legacy\n');
    expect(backend(noDbLegacy)).toBe('legacy');

    const badDbLegacy = makeDir('bad-db-legacy');
    mkdirSync(join(badDbLegacy, '.state'), { recursive: true });
    writeFileSync(join(badDbLegacy, '.state', 'sams.db'), 'not sqlite');
    writeFileSync(join(badDbLegacy, 'working-model.md'), '# Legacy working model\n');
    expect(backend(badDbLegacy)).toBe('diagnostic');
    const diagnostic = await compactPrompt(badDbLegacy);
    expect(diagnostic).toContain('diagnose lifecycle authority');
    expect(diagnostic).toContain('markdown_emergency');

    const missingStatusLegacy = makeDir('missing-status-legacy');
    writeLifecycleDb(missingStatusLegacy, null);
    writeFileSync(join(missingStatusLegacy, 'project-state.md'), '# Frozen or legacy evidence\n');
    expect(backend(missingStatusLegacy)).toBe('diagnostic');

    for (const [name, status] of [['quoted-status', '"adopted"'], ['opted-out', 'opted_out']] as const) {
      const ambiguous = makeDir(name);
      writeLifecycleDb(ambiguous, status);
      writeFileSync(join(ambiguous, 'agent-state.md'), '# Legacy evidence\n');
      expect(backend(ambiguous)).toBe('diagnostic');
    }

    const onboarding = makeDir('onboarding-no-legacy');
    writeFileSync(join(onboarding, 'sams.json'), '{"hook_enabled":false}\n');
    expect(backend(onboarding)).toBe('neutral');
    expect(await compactPrompt(onboarding)).toContain('Do not create markdown state files');
  });

  test('state_source compatibility metadata never selects SAMS', async () => {
    const root = makeDir('state-source-only');
    const dbPath = writeLifecycleDb(root, 'not_started');
    const db = new Database(dbPath);
    db.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('state_source', 'sams');
    db.close();
    ready.add(root);

    expect(backend(root)).toBe('neutral');
  });

  test('read-only/query-only lifecycle probe creates no DB, WAL, SHM, or journal sidecar', async () => {
    const root = makeDir('sidecar-proof');
    writeClosedWalLifecycleDb(root, 'adopted');
    // Model a closed WAL-mode database whose checkpoint sidecars have been
    // cleaned up.  The resolver must inspect the main database without
    // recreating either sidecar.
    ready.add(root);
    const stateDir = join(root, '.state');
    const beforeBytes = readFileSync(join(stateDir, 'sams.db'));
    const before = readdirSync(stateDir).sort();

    expect(beforeBytes[18]).toBe(2);
    expect(beforeBytes[19]).toBe(2);
    expect(backend(root)).toBe('sams');
    expect(readdirSync(stateDir).sort()).toEqual(before);
    expect(readFileSync(join(stateDir, 'sams.db'))).toEqual(beforeBytes);
    expect(before).toEqual(['sams.db']);
  });

  test('live WAL status is observed through existing sidecars without creating new files', async () => {
    const root = makeDir('live-wal-proof');
    const stateDir = join(root, '.state');
    mkdirSync(stateDir, { recursive: true });
    const dbPath = join(stateDir, 'sams.db');
    const writer = new Database(dbPath, { create: true });
    try {
      writer.exec('PRAGMA journal_mode = WAL');
      writer.exec('CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT)');
      writer.prepare('INSERT INTO project_meta (key, value) VALUES (?, ?)').run('migration_status', 'adopted');
      ready.add(root);
      const before = readdirSync(stateDir).sort();
      expect(before).toContain('sams.db-wal');
      expect(before).toContain('sams.db-shm');

      expect(backend(root)).toBe('sams');
      expect(readdirSync(stateDir).sort()).toEqual(before);
    } finally {
      writer.close();
    }
  });

  test('rollback journal and incomplete WAL topology fail closed without creating files', async () => {
    const journalRoot = makeDir('rollback-journal-proof');
    const journalDb = writeClosedWalLifecycleDb(journalRoot, 'adopted');
    writeFileSync(`${journalDb}-journal`, 'pending rollback transaction');
    ready.add(journalRoot);
    const journalStateDir = join(journalRoot, '.state');
    const journalBefore = readdirSync(journalStateDir).sort();
    expect(backend(journalRoot)).toBe('neutral');
    writeFileSync(join(journalRoot, 'project-state.md'), '# Frozen evidence\n');
    expect(backend(journalRoot)).toBe('diagnostic');
    expect(readdirSync(journalStateDir).sort()).toEqual(journalBefore);

    const walOnlyRoot = makeDir('wal-without-shm-proof');
    const walOnlyDb = writeClosedWalLifecycleDb(walOnlyRoot, 'adopted');
    writeFileSync(`${walOnlyDb}-wal`, 'incomplete WAL topology');
    writeFileSync(join(walOnlyRoot, 'agent-state.md'), '# Legacy evidence\n');
    ready.add(walOnlyRoot);
    const walOnlyStateDir = join(walOnlyRoot, '.state');
    const walOnlyBefore = readdirSync(walOnlyStateDir).sort();
    expect(backend(walOnlyRoot)).toBe('diagnostic');
    expect(readdirSync(walOnlyStateDir).sort()).toEqual(walOnlyBefore);
    expect(existsSync(`${walOnlyDb}-shm`)).toBe(false);
  });

  test('broader applicability gate preserves default OpenCode prompt outside ACF/SAMS scope', async () => {
    const root = makeDir('ordinary-project');

    expect(select(root)).toBeUndefined();
    expect(await compactPrompt(root)).toBe('OPEN_CODE_DEFAULT');
  });

  test('Associate-Fresh remains unanchored regardless of adopted/readiness state', async () => {
    const root = makeDir('fresh-agent');
    writeLifecycleDb(root, 'adopted');
    ready.add(root);

    const prompt = await compactPrompt(root, 'associate-fresh');
    expect(prompt).toContain('FRESH-PERSPECTIVE');
    expect(prompt).not.toContain('SAMS will automatically re-inject project state');
  });
});
