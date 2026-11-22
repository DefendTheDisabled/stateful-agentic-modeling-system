import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FEDERATION_DDL } from '../../src/core/federation.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

function runAtExplicitExit(script: string, args: string[], root: string, exitAfter: string, targets: string[]) {
  const preload = join(root, 'exit-on-read.ts');
  writeFileSync(preload, `
    import { Database } from 'bun:sqlite';
    import { writeSync } from 'node:fs';
    const targets = ${JSON.stringify(targets)};
    const originalExec = Database.prototype.exec;
    const originalClose = Database.prototype.close;
    Database.prototype.exec = function (sql, ...args) {
      const result = originalExec.call(this, sql, ...args);
      if (this.filename === ${JSON.stringify(exitAfter)} && sql === 'PRAGMA query_only=ON') {
        // Exercise an actual reader without leaving our own prepared statement live.
        const stmt = this.prepare('SELECT count(*) FROM sqlite_master');
        try { stmt.get(); } finally { stmt.finalize(); }
        writeSync(1, 'fixture: exiting before normal close\\n');
        process.exit(77);
      }
      return result;
    };
    Database.prototype.close = function (strict) {
      const filename = this.filename;
      originalClose.call(this, strict);
      if (strict === true && targets.includes(filename)) writeSync(1, 'closed ' + filename + '\\n');
    };
  `, 'utf8');
  const input = resolve(import.meta.dir, '../../scripts', script);
  const run = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '--preload', preload, input, ...args],
    { cwd: root, stdout: 'pipe', stderr: 'pipe', timeout: 15_000 });
  expect({ code: run.exitCode, stderr: run.exitCode === 77 ? '' : run.stderr.toString() }).toEqual({ code: 77, stderr: '' });
  expect(run.stdout.toString().trimEnd().split(/\r?\n/)).toEqual([
    'fixture: exiting before normal close', ...targets.map(path => `closed ${path}`),
  ]);
}

function makeDb(path: string, seed: (db: Database) => void) {
  const db = new Database(path);
  try { db.exec('PRAGMA journal_mode=WAL'); seed(db); } finally { db.close(true); }
}

test('vector-audit closes its actual database on explicit process exit', () => {
  const root = createIsolatedTestDir('vector-audit-exit-'), path = join(root, 'sams.db');
  makeDb(path, db => db.exec('CREATE TABLE synthetic_probe (id INTEGER PRIMARY KEY)'));
  runAtExplicitExit('vector-audit.ts', ['--db', path, '--check'], root, path, [path]);
});

test('vector-space status --all closes the federation and current project on explicit process exit', () => {
  const root = createIsolatedTestDir('vector-space-exit-'), project = join(root, 'sams.db'), fed = join(root, 'federation.db');
  makeDb(project, db => db.exec('CREATE TABLE synthetic_probe (id INTEGER PRIMARY KEY)'));
  makeDb(fed, db => {
    db.exec(FEDERATION_DDL);
    db.query('INSERT INTO projects (id, name, path, db_relative, active) VALUES (?, ?, ?, ?, 1)')
      .run('fixture-id', 'fixture-project', root, 'sams.db');
  });
  runAtExplicitExit('vector-space.ts', ['status', '--all', '--federation', fed], root, project, [fed, project]);
});
