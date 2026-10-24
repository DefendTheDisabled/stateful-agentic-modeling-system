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
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = resolve(import.meta.dir, '../..');
const SCRIPT = join(ROOT, 'scripts', 'restore-backup.ts');
const CHILD = join(ROOT, 'tests', 'fixtures', 'restore-backup-child.ts');

let projectDir: string;

function run(argv: string[]): { code: number | null; out: string; err: string } {
  const result = Bun.spawnSync([process.execPath, ...argv], {
    cwd: projectDir,
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

const runScript = (args: string[]) => run([SCRIPT, '--project', projectDir, ...args]);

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
  expect(fixture.filename).toMatch(/^sams-backup-000025-\d{8}\.db\.br$/);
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
    expect(result.out).toContain('✓ Decompressed to temporary file');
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
    expect(readdirSync(join(projectDir, '.state')).filter(name => name.endsWith('.restore-tmp'))).toEqual([]);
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
