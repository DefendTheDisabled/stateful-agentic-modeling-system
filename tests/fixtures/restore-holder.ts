/**
 * Holder process for the CP-stm-092 P1 restore tests (tests/lifecycle/restore-backup-script.test.ts).
 *
 * Stands in for an OpenCode window: it opens the database through SAMS's own openers
 * (openDatabase for a project, openFederation for the workspace federation), so the journal mode
 * and pragmas are those of a real window. A separate process is required: the gate's locks, the
 * Windows rename refusal and the POSIX overlay are all between processes.
 *
 * Usage:
 *   bun restore-holder.ts                       line protocol on stdin, one JSON reply per line
 *   bun restore-holder.ts hot-journal <dbPath>  open a DELETE-mode database, start a transaction that
 *                                               spills pages to its rollback journal, print IN-TXN
 *                                               and wait to be killed (leaves a real hot journal)
 *
 * Commands: open-project <dbPath> | open-federation <workspaceRoot> | open-raw <dbPath> |
 *           write <value> | update <value> | begin-write <value> | read | close | exit
 * `open-raw` opens without SAMS's pragmas (a non-SAMS opener: no WAL switch).
 * `--ready <file>` with an open command as argv (e.g. `open-project <dbPath> --ready <file>`) opens
 * at start and then creates <file>, for callers that cannot await a reply.
 */

import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { openDatabase } from '../../src/core/database.js';
import { openFederation } from '../../src/core/federation.js';

let db: Database | null = null;
const reply = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');

function ensureTable(): void {
  db!.exec('CREATE TABLE IF NOT EXISTS g1_probe(x TEXT)');
}

function run(cmd: string, arg: string | undefined): unknown {
  switch (cmd) {
    case 'open-project': db = openDatabase(arg!); return { ok: true };
    case 'open-federation': db = openFederation(arg!); return { ok: true };
    case 'open-raw': db = new Database(arg!); db.exec('PRAGMA busy_timeout = 200'); return { ok: true };
    case 'write': ensureTable(); db!.query('INSERT INTO g1_probe VALUES (?)').run(arg!); return { ok: true };
    case 'update': ensureTable(); db!.query('UPDATE g1_probe SET x = ?').run(arg!); return { ok: true };
    case 'begin-write': ensureTable(); db!.exec('BEGIN IMMEDIATE'); db!.query('INSERT INTO g1_probe VALUES (?)').run(arg!); return { ok: true };
    case 'read': {
      const s = db!.prepare('SELECT count(*) AS n FROM sqlite_master');
      try { return { ok: true, n: (s.get() as { n: number }).n }; } finally { s.finalize(); }
    }
    case 'close': db?.close(); db = null; return { ok: true };
    case 'exit': reply({ ok: true }); process.exit(0);
    default: return { ok: false, error: `unknown command ${cmd}` };
  }
}

const argv = process.argv.slice(2);
if (argv[0] === 'hot-journal') {
  const hot = new Database(argv[1]!);
  hot.exec('PRAGMA cache_size = 2');
  hot.exec('BEGIN');
  hot.query("UPDATE t SET x = 'UNCOMMITTED-' || hex(randomblob(200))").run();
  process.stdout.write('IN-TXN\n');
  setInterval(() => {}, 1000);
} else {
  if (argv.length > 0) {
    const ready = argv.indexOf('--ready');
    try {
      run(argv[0]!, argv[1]);
      run('read', undefined);
      if (ready >= 0) writeFileSync(argv[ready + 1]!, 'ready');
    } catch (error) {
      if (ready >= 0) writeFileSync(argv[ready + 1]!, 'error: ' + (error as Error).message);
    }
  }
  let buf = '';
  for await (const chunk of Bun.stdin.stream()) {
    buf += new TextDecoder().decode(chunk);
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line === '') continue;
      const space = line.indexOf(' ');
      const cmd = space < 0 ? line : line.slice(0, space);
      const arg = space < 0 ? undefined : line.slice(space + 1);
      try {
        reply(run(cmd, arg));
      } catch (error) {
        reply({ ok: false, error: (error as Error).message, code: (error as { code?: string }).code });
      }
    }
  }
}
