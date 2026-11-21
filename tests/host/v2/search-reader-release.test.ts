import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Activation } from '../../../src/host/v2/activation.js';
import { SearchReader, bindSearchReader } from '../../../src/host/v2/search-reader.js';
import type { SearchReaderJob } from '../../../src/host/v2/search-reader-worker.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';
import { buildCurrentIsolatedChildEnvironment } from '../../isolation/harness.js';
import { shutdownPlugin } from '../../../src/plugin/index.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';

const tick = () => Bun.sleep(10);
async function until(check: () => boolean) {
  for (const end = performance.now() + 4_000; performance.now() < end;) {
    if (check()) return;
    await tick();
  }
  throw new Error('fixture did not reach the held read mark');
}
const checkpoint = (db: Database) => db.query<{ busy: number; log: number; checkpointed: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()!;

async function noShare(path: string) {
  // A separate Windows process asks for no sharing. Rename on POSIX proves nothing about readers.
  const command = '$ErrorActionPreference="Stop"; $f=[System.IO.File]::Open($env:SAMS_HANDLE_FIXTURE,"Open","ReadWrite","None"); $f.Dispose()';
  const windows = process.env.SystemRoot ?? process.env.WINDIR;
  if (!windows) throw new Error('Windows root is required for the no-sharing fixture');
  const powershell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = Bun.spawn([powershell, '-NoProfile', '-NonInteractive', '-Command', command], {
    env: buildCurrentIsolatedChildEnvironment({ SAMS_HANDLE_FIXTURE: path }), stdout: 'ignore', stderr: 'pipe',
  });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exit !== 0 && !/used by another process|cannot access the file|sharing violation/i.test(stderr)) throw new Error(stderr);
  return exit;
}

test('T6/T7/T8: retained operation, real WAL mark and Windows lease; noisy v2 checkpoint does not wait', async () => {
  const path = join(createIsolatedTestDir('cp107-file-reader-release'), 'peer.db');
  const writer = new Database(path);
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=0; CREATE TABLE sample(v); INSERT INTO sample VALUES(1)');
  const source = new Database(path, { readonly: true });
  const events: string[] = [], owner = new Activation('release-fixture', event => events.push(event), 25);
  owner.own('admitted-source', () => source.close());
  const slot = new SearchReader(), binding = bindSearchReader(owner, slot);
  const job: SearchReaderJob = { kind: 'test-hold', db: { path, route: 'file-peer' }, input: { projectId: 'peer', ms: 3500 } };
  let callerDone = false, elapsed: number | undefined, timeout: number | undefined, busy: number | undefined;
  const result = owner.run('tool:file_search', () => binding.read(job, owner.abort.signal, () => {})).then(
    () => { callerDone = true; return 'unexpected success'; }, error => { callerDone = true; return String(error); });
  try {
    await until(() => {
      if (binding.status().state !== 'running') return false;
      writer.exec('INSERT INTO sample VALUES(2)');
      return checkpoint(writer).busy === 1;
    });
    expect(owner.operations.size).toBe(2);
    await owner.cleanup();
    expect(events).toContain('incomplete-drain');
    expect(owner.disposed).toBe(false);
    expect(callerDone).toBe(false);
    expect(checkpoint(writer).busy).toBe(1);

    if (process.platform === 'win32') expect(() => {
      renameSync(path, `${path}.moved`); renameSync(`${path}.moved`, path);
    }).toThrow();
    const contender = new Database(path);
    try {
      contender.exec('PRAGMA busy_timeout=5000');
      const originalExec = contender.exec.bind(contender);
      contender.exec = sql => {
        if (!sql.includes('wal_checkpoint')) return originalExec(sql);
        timeout = contender.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()!.timeout;
        const at = performance.now();
        const outcome = originalExec(sql);
        elapsed = performance.now() - at;
        busy = checkpoint(contender).busy; // Raw busy row; exec itself discards it.
        return outcome;
      };
      // Actual shared shutdown body, narrow v2 capability; replace only unrelated session flusher.
      await shutdownPlugin({ initialized: true, projectPath: dirname(path), db: contender, host: { teardownCheckpointNoWait: true },
        sessionManager: { shutdownSessions: () => {} } } as unknown as SAMSPluginState);
    } finally { contender.close(); }
    expect(timeout).toBe(0);
    expect(elapsed).toBeDefined();
    expect(busy).toBe(1);
    expect(callerDone).toBe(false); // the competing checkpoint did not wait for the reader.

    expect(await result).toContain('SEARCH_READER_DISPOSED');
    await until(() => owner.disposed);
    expect(events).toContain('residual-complete');
    expect(checkpoint(writer)).toMatchObject({ busy: 0, log: 0, checkpointed: 0 });
    writer.close();
    if (process.platform === 'win32') expect(await noShare(path)).toBe(0);
  } finally {
    await owner.cleanup();
    await result;
    writer.close();
  }
}, 15000);

test('T8: host-absent shutdown retains the flush/checkpoint order and original busy timeout', async () => {
  const db = new Database(':memory:');
  db.exec('PRAGMA busy_timeout = 5000');
  const trace: string[] = [], originalExec = db.exec.bind(db);
  let timeout: number | undefined;
  db.exec = (sql: string) => {
    trace.push(sql);
    if (sql.includes('wal_checkpoint')) timeout = db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()!.timeout;
    return originalExec(sql);
  };
  await shutdownPlugin({ initialized: true, projectPath: createIsolatedTestDir('cp107-checkpoint-host-absent'),
    db, sessionManager: { shutdownSessions: () => trace.push('flush') } } as unknown as SAMSPluginState);
  expect(trace).toEqual(['flush', 'PRAGMA wal_checkpoint(TRUNCATE)']);
  expect(timeout).toBe(5000);
});

test('T14: killing the isolated reader-owning process during its read mark leaves committed WAL intact', async () => {
  const path = join(createIsolatedTestDir('cp107-kill-reader'), 'sams.db');
  const writer = new Database(path);
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=0; CREATE TABLE witness(v); INSERT INTO witness VALUES(1)');
    const actor = join(import.meta.dir, '../../fixtures/search-reader-kill-actor.ts');
    child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', actor, path], {
      env: buildCurrentIsolatedChildEnvironment(), stdout: 'ignore', stderr: 'inherit',
    });
    await until(() => { writer.exec('INSERT INTO witness VALUES(2)'); return checkpoint(writer).busy === 1; });
    writer.exec('INSERT INTO witness VALUES(3)');
    expect(checkpoint(writer).busy).toBe(1);
    expect(child.exitCode).toBeNull();
    child.kill('SIGKILL');
    await child.exited;
    expect(checkpoint(writer)).toMatchObject({ busy: 0, log: 0 });
    writer.close();
    const reopen = new Database(path, { readonly: true });
    try {
      expect(reopen.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      expect(reopen.query('SELECT COUNT(*) AS n FROM witness WHERE v=3').get()).toEqual({ n: 1 });
    } finally { reopen.close(); }
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await child?.exited;
    writer.close();
  }
}, 15000);
