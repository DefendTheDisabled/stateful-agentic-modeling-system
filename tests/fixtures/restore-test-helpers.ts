/**
 * Shared helpers for the CP-stm-092 P1 restore tests: holder processes (tests/fixtures/restore-holder.ts)
 * and small synthetic databases. The restore code itself is never re-implemented here.
 */

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { getMigrationManifest } from '../../src/core/migrations.js';
import { FEDERATION_DDL, ensureFederationProjectsShape } from '../../src/core/federation.js';

const HOLDER = resolve(import.meta.dir, 'restore-holder.ts');

export interface Holder {
  send(line: string): Promise<{ ok: boolean; error?: string; code?: string; n?: number }>;
  stop(): Promise<void>;
  kill(): Promise<void>;
}

/** A holder process on the line protocol; `cwd` stands for the window's project. */
export function spawnHolder(cwd: string, argv: string[] = []): Holder {
  const proc = Bun.spawn([process.execPath, HOLDER, ...argv], {
    cwd, env: buildCurrentIsolatedChildEnvironment(), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  return {
    async send(line: string) {
      proc.stdin.write(line + '\n');
      await proc.stdin.flush();
      while (!pending.includes('\n')) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`holder exited before replying to '${line}'`);
        pending += decoder.decode(value);
      }
      const i = pending.indexOf('\n');
      const replyLine = pending.slice(0, i);
      pending = pending.slice(i + 1);
      return JSON.parse(replyLine);
    },
    async stop() {
      try { proc.stdin.write('exit\n'); await proc.stdin.flush(); } catch { /* already gone */ }
      await proc.exited;
    },
    async kill() {
      proc.kill(9);
      await proc.exited;
    },
  };
}

/** Start a holder that opens at start and signals readiness through a file (for synchronous callers). */
export function spawnReadyHolder(cwd: string, openCommand: string, target: string, readyFile: string): Holder {
  return spawnHolder(cwd, [openCommand, target, '--ready', readyFile]);
}

export function waitForFileSync(path: string, timeoutMs = 20_000): string {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    Bun.sleepSync(10);
  }
  return readFileSync(path, 'utf8');
}

/** The project UUID every probe project database carries (release item D, round 13). */
export const PROBE_PROJECT_UUID = '7e57c0de-0000-4000-8000-0000000probe';

/**
 * A database holding `values`, in the given journal mode, of the kind restore-backup.ts checks for (release item D):
 * a project database (`project_meta` holding only PROBE_PROJECT_UUID, an empty `state_entries`, this build's stamps,
 * the values in g1_probe), or a
 * federation database of exactly this build's shape (the values in user_preferences).
 */
export function makeProbeDb(path: string, mode: 'wal' | 'delete', values: string[],
  kind: 'project' | 'federation' = 'project'): string {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  try {
    db.exec(`PRAGMA journal_mode = ${mode}`);
    if (kind === 'federation') {
      // Exactly this build's federation shape: restore checks a federation backup by startup admission's rule
      // (release item D, review round 3), which refuses any other table. The values go in user_preferences.
      db.exec(FEDERATION_DDL);
      ensureFederationProjectsShape(db);
      const insert = db.prepare('INSERT INTO user_preferences(key, value) VALUES (?, ?)');
      try { values.forEach((value, i) => insert.run(`g1_probe:${String(i).padStart(4, '0')}`, value)); } finally { insert.finalize(); }
      if (mode === 'wal') db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      return path;
    }
    db.exec('CREATE TABLE g1_probe(x TEXT)');
    db.exec('CREATE TABLE project_meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE state_entries(entry_id TEXT PRIMARY KEY, invalid_at TEXT)');
    // Round 13 (review R12-01): one project's databases (the live one and its backups), as SAMS gives every database a
    // project UUID; a default restore installs only a backup carrying the restored project's own one.
    db.exec(`INSERT INTO project_meta(key, value) VALUES('project_uuid', '${PROBE_PROJECT_UUID}')`);
    // This build's stamps, as every project database SAMS has opened carries (restore refuses one without).
    db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    const stamp = db.prepare('INSERT INTO schema_migrations(version, name) VALUES (?, ?)');
    try { for (const m of getMigrationManifest()) stamp.run(m.version, m.name); } finally { stamp.finalize(); }
    const insert = db.prepare('INSERT INTO g1_probe VALUES (?)');
    try { for (const value of values) insert.run(value); } finally { insert.finalize(); }
    if (mode === 'wal') db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  return path;
}

/** g1_probe values at `path`, read and closed at once (every statement finalized). */
export function probeValues(path: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    const s = db.prepare('SELECT x FROM g1_probe ORDER BY rowid');
    try { return (s.all() as { x: string }[]).map(r => r.x); } finally { s.finalize(); }
  } finally {
    db.close();
  }
}

export function integrityOf(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    const s = db.prepare('PRAGMA integrity_check');
    try { return (s.get() as { integrity_check: string }).integrity_check; } finally { s.finalize(); }
  } finally {
    db.close();
  }
}

/** A WAL database with enough rows that damaging a few middle pages leaves its schema readable. */
export function makeDamagedDb(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  try {
    db.exec('PRAGMA page_size = 4096');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE g1_probe(x TEXT)');
    const insert = db.prepare('INSERT INTO g1_probe VALUES (?)');
    // One transaction: 3,000 autocommitted inserts each sync the WAL, about 30 s on Windows (measured
    // 2026-11-20), which spent the whole test timeout before the restore began. The pages are the same.
    db.exec('BEGIN');
    try { for (let i = 0; i < 3000; i++) insert.run(`row-${i}-${'y'.repeat(60)}`); db.exec('COMMIT'); }
    finally { if (db.inTransaction) db.exec('ROLLBACK'); insert.finalize(); }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  const bytes = readFileSync(path);
  const pages = bytes.length / 4096;
  for (let p = Math.floor(pages / 2); p < Math.floor(pages / 2) + 3; p++) bytes.fill(0xff, p * 4096 + 8, p * 4096 + 4000);
  writeFileSync(path, bytes);
}
