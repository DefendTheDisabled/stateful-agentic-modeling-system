/**
 * Regression: scripts/restore-backup.ts must verify and restore the Brotli backups SAMS writes.
 *
 * decompressIfNeeded passed the encoder-only BROTLI_PARAM_SIZE_HINT to brotliDecompressSync,
 * so Bun (1.3.14, Windows and Linux) failed decoder initialization ("Initialization failed")
 * and `--verify` / `--backup` rejected every `.db.br` file. Every backup of a database up to
 * BACKUP_BROTLI_MAX_SIZE is compressed. The backup tests decompressed with their own
 * parameterless call and never ran the script, so nothing caught it.
 *
 * A child process (tests/fixtures/restore-backup-child.ts) makes a real compressed backup with
 * performBackup and exits; the script then runs as an operator would run it, in a separate Bun
 * process inside the supervisor's isolated XDG/HOME/TEMP roots.
 *
 * CP-stm-092 P1 (G1, the real script): the gate refuses while a window holds the database in WAL
 * mode, refuses an unreadable, a non-WAL (without --confirm-closed) or a missing-but-sidecar target,
 * and treats -wal/-shm/-journal as part of the database. Holders are separate processes that open
 * through SAMS's own openers (tests/fixtures/restore-holder.ts). The publication-boundary arms, which
 * need an opener between the gate's close and the rename, are in restore-steps.test.ts.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { loadExtensions } from '../../src/core/database.js';
import {
  integrityOf, makeDamagedDb, makeProbeDb, probeValues, spawnHolder, type Holder,
} from '../fixtures/restore-test-helpers.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const ROOT = resolve(import.meta.dir, '../..');
const SCRIPT = join(ROOT, 'scripts', 'restore-backup.ts');
const CHILD = join(ROOT, 'tests', 'fixtures', 'restore-backup-child.ts');

let projectDir: string;

function run(argv: string[]): { code: number | null; out: string; err: string } {
  const result = Bun.spawnSync([process.execPath, ...argv], {
    cwd: projectDir,
    env: buildCurrentIsolatedChildEnvironment(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

const runScript = (args: string[]) => run([SCRIPT, '--project', projectDir, ...args]);
/**
 * Release item D, round 13 (review R12-01): a restore whose live database has no project identity SAMS can read (missing,
 * unreadable, damaged, not a SAMS database), so an explicit import of the folder's backup (--backup-dir): a default
 * restore installs only a backup it can show is this project's.
 */
const runExplicit = (args: string[]) => runScript(['--backup-dir', join(projectDir, '.state', 'backups'), ...args]);

/** JSON-normalized rows, so rows read here compare with rows the child printed. */
function rows(db: Database, table: string): unknown {
  return JSON.parse(JSON.stringify(db.query(`SELECT * FROM ${table} ORDER BY id`).all()));
}

const restoreTempFiles = () => readdirSync(tmpdir()).filter(name => name.startsWith('sams-restore-'));

/**
 * A compressed backup holding two entries and one history row; afterwards the live database
 * gains a third entry and an edit to the second. Returns the backup-point rows.
 */
function backupThenDiverge(): { filename: string; entries: unknown; history: unknown } {
  const child = run([CHILD, projectDir]);
  expect(child.err).toBe('');
  expect(child.code).toBe(0);
  const fixture = JSON.parse(child.out.trim().split('\n').pop()!) as { filename: string; entries: unknown[]; history: unknown[] };
  // The defect lives on the compressed path only; a raw .db here would make these tests vacuous.
  expect(fixture.filename).toMatch(/^sams-backup-\d{8}T\d{9}Z-s25-[a-z0-9]+\.db\.br$/);
  const bytes = readFileSync(join(projectDir, '.state', 'backups', fixture.filename));
  expect(bytes.subarray(0, 15).toString()).not.toBe('SQLite format 3');
  expect(fixture.entries).toHaveLength(2);
  expect(fixture.history).toHaveLength(1);
  return fixture;
}

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), 'sams-restore-script-test-'));
});

afterEach(() => {
  try { rmSync(projectDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('restore-backup.ts on a compressed backup made by performBackup', () => {
  test('--verify decompresses the .db.br and passes integrity', () => {
    const { filename } = backupThenDiverge();
    const before = restoreTempFiles();

    const result = runScript(['--verify', filename]);

    expect(result.err).not.toContain('Decompression failed');
    expect(result.out).toContain('Decompressed .db.br for verification');
    expect(result.out).toContain('✓ Integrity check PASSED');
    expect(result.out).toContain('Active state entries: 2');
    expect(result.code).toBe(0);
    expect(restoreTempFiles()).toEqual(before); // decompressed temp file removed
  });

  test('--backup restores the backup-point rows, keeps a safety copy and cleans up', () => {
    const { filename, entries, history } = backupThenDiverge();
    const before = restoreTempFiles();

    const result = runScript(['--backup', filename]);

    expect(result.err).not.toContain('Decompression failed');
    expect(result.err).not.toContain('Restore failed');
    // Release item D, review round 3: decompressed straight to the staged file that is checked and installed.
    expect(result.out).toContain('Step 0: Decompressing the backup beside the database');
    expect(result.out).toContain('✓ Staged in sams.db.restore');
    expect(result.out).toContain('✓ Restored database integrity verified');
    expect(result.out).toContain('✓ Restore complete!');
    expect(result.code).toBe(0);

    const restored = new Database(join(projectDir, '.state', 'sams.db'), { readonly: true });
    try {
      expect(restored.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
      expect(rows(restored, 'state_entries')).toEqual(entries);
      expect(rows(restored, 'state_history')).toEqual(history);
      expect(restored.query("SELECT COUNT(*) AS n FROM state_entries WHERE entry_id = 'restore-test:3'").get()).toEqual({ n: 0 });
    } finally {
      restored.close();
    }

    // The pre-restore safety copy holds the diverged live state, so the restore can be undone.
    const backupDir = join(projectDir, '.state', 'backups');
    const safety = readdirSync(backupDir).filter(name => name.startsWith('sams-pre-restore-'));
    expect(safety).toHaveLength(1);
    const safetyDb = new Database(join(backupDir, safety[0]!), { readonly: true });
    try {
      expect(safetyDb.query("SELECT content FROM state_entries WHERE entry_id = 'restore-test:3'").get())
        .toEqual({ content: 'Written after the backup point; a restore must remove it.' });
    } finally {
      safetyDb.close();
    }
    expect(readdirSync(join(projectDir, '.state')).filter(name => name.endsWith('.restore'))).toEqual([]);
    expect(restoreTempFiles()).toEqual(before);
  });
});

/** Text of each call to a Brotli decompressor in `source`, from its name to its balanced `)`. */
function decompressCalls(source: string): string[] {
  const calls: string[] = [];
  const pattern = /\b(?:brotliDecompressSync|brotliDecompress|createBrotliDecompress)\s*\(/g;
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    let depth = 0;
    let end = match.index + match[0].length - 1;
    for (; end < source.length; end++) {
      if (source[end] === '(') depth++;
      else if (source[end] === ')' && --depth === 0) break;
    }
    calls.push(source.slice(match.index, end + 1));
  }
  return calls;
}

/** BROTLI_PARAM_* are encoder parameters; a decoder accepts only BROTLI_DECODER_PARAM_*. */
const usesEncoderParam = (call: string): boolean => /\bBROTLI_PARAM_/.test(call);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
    .map(entry => join(entry.parentPath, entry.name));
}

describe('Brotli decoder options', () => {
  test('the scan flags an encoder parameter on a decoder and nothing else', () => {
    // Positive case: the defective call, as it stood in restore-backup.ts.
    expect(decompressCalls(`zlib.brotliDecompressSync(compressed, {
      params: { [zlib.constants.BROTLI_PARAM_SIZE_HINT]: compressed.length * 20 },
      maxOutputLength: 500 * 1024 * 1024, // guard
    });`).map(usesEncoderParam)).toEqual([true]);
    // Confusable negatives: an encoder parameter on the compressor, and decoder-only options.
    expect(decompressCalls('zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });')).toEqual([]);
    expect(decompressCalls(`zlib.brotliDecompressSync(c, {
      params: { [zlib.constants.BROTLI_DECODER_PARAM_LARGE_WINDOW]: 1 }, maxOutputLength: f(1) });`).map(usesEncoderParam)).toEqual([false]);
  });

  test('no decompress call in src/ or scripts/ passes an encoder parameter', () => {
    const offenders = [...sourceFiles(join(ROOT, 'src')), ...sourceFiles(join(ROOT, 'scripts'))]
      .flatMap(file => decompressCalls(readFileSync(file, 'utf8')).filter(usesEncoderParam).map(call => `${file}: ${call}`));
    expect(offenders).toEqual([]);
  });

  test('the restore script keeps its 500 MB decompression-bomb guard', () => {
    const calls = decompressCalls(readFileSync(SCRIPT, 'utf8'));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('maxOutputLength: 500 * 1024 * 1024');
  });
});

// ─── CP-stm-092 P1 (G1): the gate, the sidecar unit and the single rename ───────────────────

const BACKUP_NAME = 'sams-backup-000001-20261020.db';
const holders: Holder[] = [];

function liveDb(): string {
  return join(projectDir, '.state', 'sams.db');
}

/** An uncompressed backup in .state/backups holding g1_probe = ['restored']. */
function plainBackup(dir = join(projectDir, '.state', 'backups'), name = BACKUP_NAME): string {
  // Release item D: restore checks the kind of database, so a federation backup carries the federation's tables.
  makeProbeDb(join(dir, name), 'delete', ['restored'], name.startsWith('federation-backup-') ? 'federation' : 'project');
  return name;
}

function holder(cwd = projectDir): Holder {
  const h = spawnHolder(cwd);
  holders.push(h);
  return h;
}

const output = (r: { out: string; err: string }) => r.out + r.err;
const safetyCopies = (dir = join(projectDir, '.state', 'backups')) =>
  readdirSync(dir).filter(name => name.startsWith('sams-pre-restore-') && name.endsWith('.db'));
const leftovers = () => readdirSync(join(projectDir, '.state')).filter(name => name.endsWith('.restore'));
const sidecarsBeside = (path: string) => ['-wal', '-shm', '-journal'].filter(suffix => existsSync(path + suffix));

describe('CP-stm-092 P1: restore-backup.ts refuses while a window holds the database', () => {
  afterEach(async () => {
    for (const h of holders.splice(0)) await h.kill();
  });

  test('a missing database whose -wal/-journal remain is refused, files untouched', () => {
    const name = plainBackup();
    writeFileSync(liveDb() + '-wal', Buffer.alloc(4096, 7));
    writeFileSync(liveDb() + '-journal', Buffer.from('d9d505f920a163d7', 'hex'));
    const result = runExplicit(['--backup', name]);
    expect(output(result)).toContain(`${liveDb()} is missing but its -wal, -journal file(s) remain`);
    expect(output(result)).toContain('Nothing was changed.');
    expect(result.code).toBe(1);
    expect(existsSync(liveDb())).toBe(false);
    expect(readFileSync(liveDb() + '-wal')).toEqual(Buffer.alloc(4096, 7));
    expect(readFileSync(liveDb() + '-journal').toString('hex')).toBe('d9d505f920a163d7');
    expect(leftovers()).toEqual([]);
  });

  test('a missing database with no sidecars restores into the empty path', () => {
    const name = plainBackup();
    const result = runExplicit(['--backup', name]);
    expect(output(result)).toContain('✓ Restore complete!');
    expect(result.code).toBe(0);
    expect(probeValues(liveDb())).toEqual(['restored']);
  });

  test('an idle WAL holder is refused; the live file and the holder are untouched', async () => {
    makeProbeDb(liveDb(), 'wal', ['prestate']);
    const name = plainBackup();
    const h = holder();
    expect((await h.send(`open-project ${liveDb()}`)).ok).toBe(true);
    expect((await h.send('write held-ack')).ok).toBe(true);
    const ino = statSync(liveDb()).ino;

    const result = runScript(['--backup', name]);

    expect(output(result)).toContain(`✗ ${liveDb()} is open in another OpenCode window. Close every window using this project, then retry. Nothing was changed.`);
    expect(output(result)).not.toContain('No active connections detected');
    expect(result.code).toBe(1);
    expect(statSync(liveDb()).ino).toBe(ino);
    expect(safetyCopies()).toEqual([]);
    expect(leftovers()).toEqual([]);
    // The holder keeps working on the same file, and its later write survives at the live path.
    expect((await h.send('write after-refusal')).ok).toBe(true);
    expect((await h.send('close')).ok).toBe(true);
    expect(probeValues(liveDb())).toEqual(['prestate', 'held-ack', 'after-refusal']);
  });

  test('a holder in the middle of a write is refused', async () => {
    makeProbeDb(liveDb(), 'wal', ['prestate']);
    const name = plainBackup();
    const h = holder();
    expect((await h.send(`open-project ${liveDb()}`)).ok).toBe(true);
    expect((await h.send('begin-write uncommitted')).ok).toBe(true);
    const result = runScript(['--backup', name]);
    expect(output(result)).toContain('is open in another OpenCode window');
    expect(result.code).toBe(1);
    expect((await h.send('close')).ok).toBe(true);
    expect(probeValues(liveDb())).toEqual(['prestate']);
  });

  test('a federation restore is refused while a window of another project holds federation.db', async () => {
    const workspace = projectDir;
    const projectA = join(workspace, 'project-a');
    const projectB = join(workspace, 'project-b');
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    const federationDb = join(workspace, '.sams', 'federation.db');
    const h = holder(projectB);
    expect((await h.send(`open-federation ${workspace}`)).ok).toBe(true);
    expect((await h.send('write registry-ack')).ok).toBe(true);
    const name = plainBackup(join(workspace, '.sams', 'backups'), 'federation-backup-20261020.db');

    // Composition with CP-stm-094 C: a federation restore names its workspace explicitly.
    const result = run([SCRIPT, '--federation', '--federation-root', workspace, '--backup', name]);

    expect(output(result)).toContain(`✗ ${federationDb} is open in another OpenCode window. Every window in every project of this workspace keeps the federation open; close them all, then retry. Nothing was changed.`);
    expect(result.code).toBe(1);
    expect((await h.send('write after-refusal')).ok).toBe(true);
    expect((await h.send('close')).ok).toBe(true);
    expect(probeValues(federationDb)).toEqual(['registry-ack', 'after-refusal']);
  });

  test('a non-WAL target is refused without --confirm-closed and restores with it', () => {
    makeProbeDb(liveDb(), 'delete', ['prestate']);
    const name = plainBackup();

    const refused = runScript(['--backup', name]);
    expect(output(refused)).toContain(`✗ ${liveDb()} is not in WAL mode, so this check cannot see a window that has it open but idle. Make sure every window using it is closed, then re-run with --confirm-closed. Nothing was changed.`);
    expect(refused.code).toBe(1);
    expect(probeValues(liveDb())).toEqual(['prestate']);
    expect(safetyCopies()).toEqual([]);

    const confirmed = runScript(['--backup', name, '--confirm-closed']);
    expect(output(confirmed)).toContain('✓ Exclusive lock held (non-WAL; relying on --confirm-closed)');
    expect(output(confirmed)).toContain('✓ Restore complete!');
    expect(confirmed.code).toBe(0);
    expect(probeValues(liveDb())).toEqual(['restored']);
  });

  test('a header-corrupt target is refused with the move-aside instruction, files unchanged', () => {
    mkdirSync(join(projectDir, '.state'), { recursive: true });
    writeFileSync(liveDb(), Buffer.alloc(8192, 0x41));
    const name = plainBackup();
    const result = runExplicit(['--backup', name]);
    expect(output(result)).toContain(`✗ ${liveDb()} cannot be read as a database, so this script cannot check it or copy it safely. With every window closed, move it together with its -wal, -shm and -journal files out of this folder, then run the restore again: it restores into the empty path. Nothing was changed.`);
    expect(result.code).toBe(1);
    expect(readFileSync(liveDb())).toEqual(Buffer.alloc(8192, 0x41));
    expect(safetyCopies()).toEqual([]);
  });

  test('success: backup-point rows, a safety copy of the diverged state, no temp file and no sidecar', () => {
    makeProbeDb(liveDb(), 'wal', ['prestate']);
    const name = plainBackup();
    const result = runScript(['--backup', name]);
    expect(output(result)).toContain('✓ No window has the database open (exclusive lock held)');
    expect(output(result)).toContain('✓ WAL folded into the database; -wal and -shm removed');
    expect(output(result)).toContain('✓ Restored database integrity verified');
    expect(output(result)).toContain('✓ Restore complete!');
    expect(result.code).toBe(0);
    expect(probeValues(liveDb())).toEqual(['restored']);
    const safety = safetyCopies();
    expect(safety).toHaveLength(1);
    expect(probeValues(join(projectDir, '.state', 'backups', safety[0]!))).toEqual(['prestate']);
    expect(leftovers()).toEqual([]);
    expect(sidecarsBeside(liveDb())).toEqual([]);
  });

  test('windows opened after a successful restore keep every acknowledged write', async () => {
    makeProbeDb(liveDb(), 'wal', ['prestate']);
    const name = plainBackup();
    expect(runScript(['--backup', name]).code).toBe(0);
    const a = holder();
    const b = holder();
    expect((await a.send(`open-project ${liveDb()}`)).ok).toBe(true);
    expect((await a.send('write a-first')).ok).toBe(true);
    expect((await b.send(`open-project ${liveDb()}`)).ok).toBe(true);
    expect((await b.send('write b-only')).ok).toBe(true);
    expect((await b.send('close')).ok).toBe(true);
    expect((await a.send('write a-second')).ok).toBe(true);
    expect((await a.send('close')).ok).toBe(true);
    expect(probeValues(liveDb())).toEqual(['restored', 'a-first', 'b-only', 'a-second']);
    expect(integrityOf(liveDb())).toBe('ok');
  });

  test('damaged data with a readable schema: raw copy of the whole unit (incl. -journal), re-gate, fold', () => {
    makeDamagedDb(liveDb());
    writeFileSync(liveDb() + '-journal', Buffer.alloc(512, 0)); // inactive journal: part of the unit
    const name = plainBackup();
    const result = runExplicit(['--backup', name]);
    expect(output(result)).toContain('VACUUM INTO failed');
    expect(output(result)).toContain('✓ Safety copy created (raw copy)');
    expect(output(result)).toContain('✓ Restore complete!');
    expect(result.code).toBe(0);
    const safety = safetyCopies();
    expect(safety).toHaveLength(1);
    expect(existsSync(join(projectDir, '.state', 'backups', safety[0]! + '-journal'))).toBe(true);
    expect(probeValues(liveDb())).toEqual(['restored']);
    expect(sidecarsBeside(liveDb())).toEqual([]);
  });

  test('a hot rollback journal on a DELETE-mode target is rolled back by the gate and gone before the rename', async () => {
    mkdirSync(join(projectDir, '.state'), { recursive: true });
    const seed = new Database(liveDb(), { create: true });
    seed.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t(x)');
    const insert = seed.prepare('INSERT INTO t VALUES (?)');
    for (let i = 0; i < 200; i++) insert.run(`committed-${i}-${'o'.repeat(300)}`);
    insert.finalize();
    seed.close();
    const killed = Bun.spawn([process.execPath, resolve(ROOT, 'tests', 'fixtures', 'restore-holder.ts'), 'hot-journal', liveDb()], {
      cwd: projectDir, env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe',
    });
    const reader = killed.stdout.getReader();
    let seen = '';
    while (!seen.includes('IN-TXN')) seen += new TextDecoder().decode((await reader.read()).value);
    killed.kill(9);
    await killed.exited;
    // A real hot journal: non-zero header, left by a killed transaction that spilled pages.
    expect(readFileSync(liveDb() + '-journal').subarray(0, 8).toString('hex')).not.toBe('0000000000000000');
    const name = plainBackup();

    const result = runExplicit(['--backup', name, '--confirm-closed']);

    expect(output(result)).toContain('✓ Restore complete!');
    expect(result.code).toBe(0);
    expect(sidecarsBeside(liveDb())).toEqual([]);
    expect(probeValues(liveDb())).toEqual(['restored']);
    expect(integrityOf(liveDb())).toBe('ok');
    // The safety copy holds the committed rows: the gate rolled the uncommitted transaction back.
    const safety = new Database(join(projectDir, '.state', 'backups', safetyCopies()[0]!), { readonly: true });
    try {
      const s = safety.prepare("SELECT count(*) AS n FROM t WHERE x LIKE 'committed-%'");
      expect(s.get()).toEqual({ n: 200 });
      s.finalize();
    } finally {
      safety.close();
    }
  });

  test('an inactive (zero-header) journal beside a WAL target is removed before the rename', () => {
    makeProbeDb(liveDb(), 'wal', ['prestate']);
    writeFileSync(liveDb() + '-journal', Buffer.alloc(512, 0));
    const name = plainBackup();
    const result = runScript(['--backup', name]);
    expect(output(result)).toContain('✓ Restore complete!');
    expect(result.code).toBe(0);
    expect(sidecarsBeside(liveDb())).toEqual([]);
    expect(probeValues(liveDb())).toEqual(['restored']);
  });

  const vecAvailable = (() => {
    const probe = new Database(':memory:');
    try { return loadExtensions(probe).vecLoaded; } catch { return false; } finally { probe.close(); }
  })();

  test.skipIf(!vecAvailable)('a backup that retains vec0 tables restores and verifies without sqlite-vec', () => {
    makeProbeDb(liveDb(), 'wal', ['prestate']);
    const backupPath = join(projectDir, '.state', 'backups', BACKUP_NAME);
    makeProbeDb(backupPath, 'delete', ['restored']);
    const withVec = new Database(backupPath);
    try {
      loadExtensions(withVec);
      withVec.exec('CREATE VIRTUAL TABLE vec_probe USING vec0(embedding float[4])');
      withVec.exec("INSERT INTO vec_probe(rowid, embedding) VALUES (1, '[0.1, 0.2, 0.3, 0.4]')");
    } finally {
      withVec.close();
    }
    const result = runScript(['--backup', BACKUP_NAME]);
    expect(output(result)).toContain('✓ Restored database integrity verified');
    expect(result.code).toBe(0);
    const restored = new Database(liveDb(), { readonly: true });
    try {
      const s = restored.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'vec_probe'");
      expect(s.get()).toEqual({ n: 1 });
      s.finalize();
    } finally {
      restored.close();
    }
  });
});
