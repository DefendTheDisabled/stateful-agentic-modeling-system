/**
 * CP-stm-094 C (G-C) - backups and restore bind to ONE federation endpoint.
 *
 * Worker side: the plugin passes the opened federation handle's database path and the selected
 * workspace root together; the real backup Worker writes into that root's `.sams/backups`, whatever
 * nearer `.sams` marker or out-of-tree project layout surrounds the session, and creates the folder
 * non-recursively. A mismatched pair or a vanished `.sams` is refused with nothing created.
 *
 * Restore side: `scripts/restore-backup.ts --federation` requires `--federation-root
 * <existing-workspace>` for list, verify and restore and never walks from the current directory.
 * Each script case runs from inside a decoy workspace whose own federation database and backup
 * folder would win a cwd walk; the decoy staying byte-identical is the discriminating check.
 * This is the standalone binding on the Brotli-fixed base, not CP-stm-092 P1's physical-safety
 * sequence (composed with CP-stm-092 P1: its guarded absent-target path governs).
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import * as zlib from 'node:zlib';
import { openFederation, registerProject } from '../../src/core/federation.js';
import {
  ensureFederationBackupDir,
  federationEndpointBackupDir,
  getDefaultBackupConfig,
  runFederationBackup,
} from '../../src/lifecycle/backup.js';
import { launchBackupJob, type BackupJobOutcome } from '../../src/lifecycle/backup-launcher.js';
import { __resetSingleFlightRegistryForTests, createOwnerToken } from '../../src/core/single-flight-registry.js';
import { initializePlugin, shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const ROOT = resolve(import.meta.dir, '../..');
const SCRIPT = join(ROOT, 'scripts', 'restore-backup.ts');

let base: string;
const open: Database[] = [];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'sams-cp094-c-'));
  __resetSingleFlightRegistryForTests();
});

afterEach(() => {
  for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } }
  try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
});

function dir(...parts: string[]): string {
  const path = join(base, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

const fedPath = (root: string) => join(root, '.sams', 'federation.db');

/** A workspace with a federation database carrying one distinguishing project row; backup due. */
function workspace(root: string, marker: string): Database {
  const fed = openFederation(root);
  open.push(fed);
  registerProject(fed, marker, join(root, `${marker}-project`), marker);
  fed.query("INSERT INTO user_preferences (key, value) VALUES ('federation_backup_change_counter', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  return fed;
}

function closeAll(): void {
  for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } }
}

function projectIds(path: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.query<{ id: string }, []>('SELECT id FROM projects ORDER BY id').all().map(r => r.id);
  } finally {
    db.close();
  }
}

/** sha256 of every file under a directory (relative path → hash): a byte-preservation witness. */
function treeHashes(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name);
      if (name.isDirectory()) walk(p);
      else out[p.slice(root.length)] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(root);
  return out;
}

async function settle<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the job did not settle within ${ms} ms`)), ms);
  });
  try { return await Promise.race([promise, bound]); } finally { clearTimeout(timer); }
}

// ─── Worker side ────────────────────────────────────────────

describe('CP-stm-094 G-C - the backup destination is the selected endpoint', () => {
  test('the endpoint pair is checked before any destination write', () => {
    const a = dir('a'); const b = dir('b');
    workspace(a, 'a-marker');
    expect(federationEndpointBackupDir(a, fedPath(a))).toBe(join(a, '.sams', 'backups'));
    // Separator/trailing-separator spellings of the same pair are the same endpoint.
    expect(federationEndpointBackupDir(`${a}/`, fedPath(a).replace(/\\/g, '/'))).toBe(join(`${a}/`, '.sams', 'backups'));
    expect(() => federationEndpointBackupDir(b, fedPath(a))).toThrow(/endpoint mismatch/);
    expect(existsSync(join(a, '.sams', 'backups'))).toBe(false);
    expect(existsSync(join(b, '.sams'))).toBe(false);
  });

  test('runFederationBackup refuses a mismatched pair and creates nothing at either root', async () => {
    const a = dir('a'); const b = dir('b');
    const fed = workspace(a, 'a-marker');
    await expect(runFederationBackup(fed, getDefaultBackupConfig(), b)).rejects.toThrow(/endpoint mismatch/);
    expect(existsSync(join(a, '.sams', 'backups'))).toBe(false);
    expect(existsSync(join(b, '.sams'))).toBe(false);
  });

  test('the backups folder is created non-recursively: a vanished workspace or .sams is never recreated', () => {
    const gone = join(base, 'gone-workspace');
    expect(() => ensureFederationBackupDir(join(gone, '.sams', 'backups'))).toThrow(/parent is missing/);
    expect(existsSync(gone)).toBe(false);
    const bare = dir('bare');
    expect(() => ensureFederationBackupDir(join(bare, '.sams', 'backups'))).toThrow(/parent is missing/);
    expect(existsSync(join(bare, '.sams'))).toBe(false);
    // An existing folder (another creator) is accepted; a file in its place is refused.
    const ok = dir('ok', '.sams');
    ensureFederationBackupDir(join(ok, 'backups'));
    ensureFederationBackupDir(join(ok, 'backups'));
    writeFileSync(join(ok, 'file-backups'), 'x');
    expect(() => ensureFederationBackupDir(join(ok, 'file-backups'))).toThrow(/not a directory/);
  });

  test('real Worker: content and destination match the selected database despite nearer markers and an out-of-tree project', async () => {
    const outer = dir('outer');
    workspace(outer, 'outer-marker');
    // A nearer bare marker and a nearer decoy federation, both inside the selected workspace.
    dir('outer', 'nested', '.sams');
    const decoy = dir('outer', 'decoy');
    workspace(decoy, 'decoy-marker');
    const decoyBefore = treeHashes(join(decoy, '.sams'));
    const main = new Database(':memory:');
    open.push(main);

    const job = launchBackupJob({
      db: main, owner: createOwnerToken('cp094-c'), config: getDefaultBackupConfig(), project: null,
      federation: { dbPath: fedPath(outer), root: outer },
    });
    expect(job.parts).toEqual({ project: 'not_requested', federation: 'launched' });
    const outcome = await settle(job.done as Promise<BackupJobOutcome | null>, 55_000);
    expect(outcome?.result?.federation?.status).toBe('created');

    const files = readdirSync(join(outer, '.sams', 'backups')).filter(f => f.startsWith('federation-backup-'));
    expect(files).toHaveLength(1);
    expect(existsSync(join(outer, 'nested', '.sams', 'backups'))).toBe(false);
    expect(treeHashes(join(decoy, '.sams'))).toEqual(decoyBefore);
    // The backup holds the selected database's rows, not a decoy's.
    const raw = files[0].endsWith('.br') ? zlib.brotliDecompressSync(readFileSync(join(outer, '.sams', 'backups', files[0])))
      : readFileSync(join(outer, '.sams', 'backups', files[0]));
    const copy = join(dir('scratch'), 'restored.db');
    writeFileSync(copy, raw);
    expect(projectIds(copy)).toEqual(['outer-marker']);
  }, 60_000);

  test('real Worker: a mismatched pair fails the federation part and writes nothing', async () => {
    const a = dir('a'); const b = dir('b');
    workspace(a, 'a-marker');
    const main = new Database(':memory:');
    open.push(main);
    const job = launchBackupJob({
      db: main, owner: createOwnerToken('cp094-c-bad'), config: getDefaultBackupConfig(), project: null,
      federation: { dbPath: fedPath(a), root: b },
    });
    const outcome = await settle(job.done as Promise<BackupJobOutcome | null>, 55_000);
    expect(outcome?.result?.federation?.status).not.toBe('created');
    expect(existsSync(join(a, '.sams', 'backups'))).toBe(false);
    expect(existsSync(join(b, '.sams'))).toBe(false);
  }, 60_000);
});

describe('CP-stm-094 G-C - initialization fixes the endpoint with the handle it describes', () => {
  let state: SAMSPluginState | null = null;
  afterEach(() => { if (state) shutdownPlugin(state); state = null; });

  test('an explicit outer selection with a nearer bare marker: the handler holds the selected root and opened database', () => {
    const outer = dir('outer');
    const project = dir('outer', 'nested', 'proj');
    dir('outer', 'nested', '.sams'); // nearer marker: the old backup-time walk chose this folder
    state = initializePlugin({
      projectPath: project, embeddingProvider: new MockEmbeddingProvider(),
      environment: { ...buildCurrentIsolatedChildEnvironment(), SAMS_WORKSPACE_ROOT: outer },
    });
    expect(state.federationDb).not.toBeNull();
    const endpoint = (state.messageHandler as unknown as { deps: { federationEndpoint: unknown } }).deps.federationEndpoint;
    expect(endpoint).toEqual({ root: outer, dbPath: state.federationDb!.filename });
    expect(resolve(state.federationDb!.filename).toLowerCase()).toBe(resolve(fedPath(outer)).toLowerCase());
  });

  test('a disabled federation leaves no endpoint (no backup-time walk finds the nearer marker)', () => {
    const project = dir('outer', 'proj');
    dir('outer', '.sams');
    writeFileSync(join(project, 'sams.json'), JSON.stringify({ federation_root: null }));
    state = initializePlugin({
      projectPath: project, embeddingProvider: new MockEmbeddingProvider(),
      environment: { ...buildCurrentIsolatedChildEnvironment() },
    });
    expect(state.federationDb).toBeNull();
    expect((state.messageHandler as unknown as { deps: { federationEndpoint: unknown } }).deps.federationEndpoint).toBeNull();
  });
});

// ─── Restore side ───────────────────────────────────────────

describe('CP-stm-094 G-C - restore-backup.ts --federation uses one explicit endpoint', () => {
  const BACKUP = 'federation-backup-20261020T120000.db';
  const DECOY_ONLY = 'federation-backup-20250101T000000.db';
  let target: string;
  let decoy: string;
  let cwd: string;

  /** The selected workspace (backup, then a post-backup row) and a decoy that a cwd walk would choose. */
  function fixture(): void {
    target = dir('target');
    const fed = workspace(target, 'target-marker');
    mkdirSync(join(target, '.sams', 'backups'));
    fed.exec(`VACUUM INTO '${join(target, '.sams', 'backups', BACKUP).replace(/'/g, "''")}'`);
    registerProject(fed, 'post-backup', join(target, 'post-backup-project'), 'post-backup');
    decoy = dir('decoy');
    const decoyFed = workspace(decoy, 'decoy-marker');
    mkdirSync(join(decoy, '.sams', 'backups'));
    decoyFed.exec(`VACUUM INTO '${join(decoy, '.sams', 'backups', DECOY_ONLY).replace(/'/g, "''")}'`);
    decoyFed.exec(`VACUUM INTO '${join(decoy, '.sams', 'backups', BACKUP).replace(/'/g, "''")}'`);
    cwd = dir('decoy', 'proj');
    closeAll();
  }

  function script(args: string[]): { code: number | null; out: string; err: string } {
    const result = Bun.spawnSync([process.execPath, SCRIPT, ...args], { cwd, env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe' });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  }

  test('--list and --verify read the named workspace, not the cwd walk', () => {
    fixture();
    const decoyBefore = treeHashes(decoy);
    const list = script(['--federation', '--federation-root', target, '--list']);
    expect(list.code).toBe(0);
    expect(list.out).toContain(`Federation target: ${fedPath(target)}`);
    expect(list.out).toContain(BACKUP);
    expect(list.out).not.toContain(DECOY_ONLY);
    const verify = script(['--federation', '--federation-root', target, '--verify', BACKUP]);
    expect(verify.code).toBe(0);
    expect(verify.out).toContain(join(target, '.sams', 'backups'));
    expect(treeHashes(decoy)).toEqual(decoyBefore);
  });

  test('--backup restores the named workspace database; the decoy stays byte-identical', () => {
    fixture();
    const decoyBefore = treeHashes(decoy);
    expect(projectIds(fedPath(target))).toEqual(['post-backup', 'target-marker']);
    const restore = script(['--federation', '--federation-root', target, '--backup', BACKUP]);
    expect(restore.err).toBe('');
    expect(restore.code).toBe(0);
    expect(projectIds(fedPath(target))).toEqual(['target-marker']);
    expect(treeHashes(decoy)).toEqual(decoyBefore);
  });

  test('missing argument, absent root, file root and incompatible flags refuse before any target access', () => {
    fixture();
    const before = { target: treeHashes(target), decoy: treeHashes(decoy) };
    const missing = join(base, 'no-such-workspace');
    const fileRoot = join(base, 'a-file');
    writeFileSync(fileRoot, 'not a workspace');
    const cases: Array<{ args: string[]; message: RegExp }> = [
      { args: ['--federation', '--list'], message: /requires --federation-root/ },
      { args: ['--federation', '--backup', BACKUP], message: /requires --federation-root/ },
      { args: ['--federation', '--verify', BACKUP], message: /requires --federation-root/ },
      { args: ['--federation', '--federation-root', missing, '--backup', BACKUP], message: /not found or not a directory/ },
      { args: ['--federation', '--federation-root', fileRoot, '--list'], message: /not found or not a directory/ },
      { args: ['--federation', '--project', cwd, '--federation-root', target, '--list'], message: /--project cannot be combined/ },
      { args: ['--federation-root', target, '--list'], message: /only valid with --federation/ },
    ];
    for (const c of cases) {
      const r = script(c.args);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(c.message);
    }
    expect(existsSync(missing)).toBe(false);
    expect(treeHashes(target)).toEqual(before.target);
    expect(treeHashes(decoy)).toEqual(before.decoy);
  });

  test('a backup name that is a path (traversal, subfolder, absolute) is refused before target access', () => {
    fixture();
    const before = treeHashes(target);
    for (const name of [`..${'/'}${BACKUP}`, `sub\\${BACKUP}`, join(decoy, '.sams', 'backups', BACKUP), '..']) {
      for (const op of ['--backup', '--verify']) {
        const r = script(['--federation', '--federation-root', target, op, name]);
        expect(r.code).toBe(1);
        expect(r.err).toContain('must be a file name');
      }
    }
    expect(treeHashes(target)).toEqual(before);
  });

  // Composition with CP-stm-092 P1: C's interim absent-target refusal is removed and P1's guarded
  // absent-target path governs, at the one selected endpoint.
  test('an absent federation target follows the P1 guarded path at the selected endpoint; the decoy is untouched', () => {
    fixture();
    const empty = dir('empty-workspace', '.sams', 'backups');
    writeFileSync(join(empty, BACKUP), readFileSync(join(target, '.sams', 'backups', BACKUP)));
    const root = join(base, 'empty-workspace');
    const decoyBefore = treeHashes(decoy);
    const r = script(['--federation', '--federation-root', root, '--backup', BACKUP]);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(projectIds(fedPath(root))).toEqual(['target-marker']);
    expect(treeHashes(decoy)).toEqual(decoyBefore);
  });
});
