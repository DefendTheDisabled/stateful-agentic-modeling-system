/**
 * CP-stm-092 P4 (G4): SIGINT/SIGTERM handling through one process-global record.
 *
 * The defect: each plugin instance installed its own handler that called process.exit(0), so a
 * POSIX SIGTERM ended with status 0 instead of 143, only the first instance's project was shut
 * down, and SAMS pre-empted the host's own SIGINT handling (stream B B-R4).
 *
 * Signal arms run in a child process (tests/fixtures/signal-child.ts) that loads two physically
 * separate copies of the registry module, so the shared record is exercised across module copies.
 * POSIX arms deliver a real signal with process.kill; the Windows entry is process.emit, because a
 * Windows process.kill of itself terminates without running listeners.
 */

import { describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const ROOT = resolve(import.meta.dir, '../..');
const CHILD = join(ROOT, 'tests', 'fixtures', 'signal-child.ts');
const posix = process.platform !== 'win32';

function runChild(args: string[]): { exitCode: number | null; signalCode: string | null; lines: string[]; stderr: string } {
  const r = Bun.spawnSync([process.execPath, CHILD, ...args], { env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe' });
  return {
    exitCode: r.exitCode,
    signalCode: (r as unknown as { signalCode?: string | null }).signalCode ?? null,
    lines: r.stdout.toString().trim().split('\n'),
    stderr: r.stderr.toString(),
  };
}

const preamble = ['independent:true', 'entries:2', 'listeners:1'];

describe('CP-stm-092 P4: SAMS as the sole listener', () => {
  for (const [signal, status] of [['SIGTERM', 143], ['SIGINT', 130]] as const) {
    test.skipIf(!posix)(`${signal}: both module copies' projects are cleaned up and the process is killed by the signal`, () => {
      const r = runChild([signal]);
      expect(r.lines).toEqual([...preamble, 'cleanup:A', 'cleanup:B']);
      // Killed by the signal (shell status 128 + n), not exit(0).
      expect(r.signalCode === signal || r.exitCode === status).toBe(true);
      expect(r.exitCode === 0).toBe(false);
    });
  }

  test.skipIf(!posix)('a cleanup that throws does not stop the next one', () => {
    const r = runChild(['SIGTERM', '--throw-first']);
    expect(r.lines).toEqual([...preamble, 'cleanup:A', 'cleanup:B']);
    expect(r.signalCode === 'SIGTERM' || r.exitCode === 143).toBe(true);
  });

  test('instance reloads leave no stale entry in the record', () => {
    const r = runChild(['SIGINT', '--churn', '--emit']);
    expect(r.lines.slice(0, 3)).toEqual(preamble);
    expect(r.lines).not.toContain('stale-cleanup');
    expect(r.lines).toContain('cleanup:A');
    expect(r.lines).toContain('cleanup:B');
  });

  test('Windows entry (process.emit): both cleanups run, then exit(0) on Windows or the re-raised signal elsewhere', () => {
    const r = runChild(['SIGINT', '--emit']);
    expect(r.lines).toEqual([...preamble, 'cleanup:A', 'cleanup:B']);
    if (process.platform === 'win32') {
      expect(r.exitCode).toBe(0);
    } else {
      expect(r.signalCode === 'SIGINT' || r.exitCode === 130).toBe(true);
    }
  });
});

describe('CP-stm-092 P4: another listener owns the outcome', () => {
  test.skipIf(!posix)('with another SIGTERM listener SAMS does nothing and the process continues', () => {
    const r = runChild(['SIGTERM', '--other-listener']);
    expect(r.lines).toEqual([...preamble, 'other-listener', 'still-running']);
    expect(r.exitCode).toBe(7);
  });

  test('with another listener on the emitted signal SAMS does nothing (any platform)', () => {
    const r = runChild(['SIGINT', '--other-listener', '--emit']);
    expect(r.lines).toEqual([...preamble, 'other-listener', 'still-running']);
    expect(r.exitCode).toBe(7);
  });
});

// Audit M1 (2026-10-21): a `once` listener is removed just before it is called, and an ordinary
// listener may remove itself; when either ran BEFORE SAMS in the same delivery, a count taken at
// SAMS's turn no longer showed it, and SAMS cleaned up and exited although the host had handled
// the signal and chosen to continue. SAMS's handler is now prepended, so it decides first.
describe('CP-stm-092 P4 (audit M1): a foreign listener owns the outcome in either registration order', () => {
  const kinds = ['on', 'once', 'self'] as const;
  for (const kind of kinds) {
    for (const order of ['before', 'after'] as const) {
      const expected = ['independent:true', 'entries:2', `listeners:${order === 'before' ? 2 : 1}`, 'foreign', 'still-running'];
      test(`${kind} listener registered ${order} SAMS (emitted SIGINT, any platform): SAMS does nothing; the process continues`, () => {
        const r = runChild(['SIGINT', `--foreign=${kind}-${order}`, '--emit']);
        expect(r.lines).toEqual(expected);
        expect(r.exitCode).toBe(7);
      });
      test.skipIf(!posix)(`${kind} listener registered ${order} SAMS (real SIGTERM): SAMS does nothing; the process continues`, () => {
        const r = runChild(['SIGTERM', `--foreign=${kind}-${order}`]);
        expect(r.lines).toEqual(expected);
        expect(r.exitCode).toBe(7);
      });
    }
  }

  test('RESIDUAL (documents it; not a pass): a self-removing listener PREPENDED after SAMS installed runs first, unseen, and SAMS then treats the signal as its own', () => {
    const r = runChild(['SIGINT', '--foreign=prepend-once-after', '--emit']);
    expect(r.lines).toEqual(['independent:true', 'entries:2', 'listeners:1', 'foreign', 'cleanup:A', 'cleanup:B']);
  });
});

describe('CP-stm-092 P4: shutdownPlugin', () => {
  function fakeState(flush: () => void) {
    const calls: string[] = [];
    const db = { exec: (sql: string) => { calls.push(`exec:${sql}`); }, close: () => { calls.push('close:db'); } };
    const state = {
      initialized: true,
      projectPath: join(ROOT, 'tests', 'fixtures', 'no-such-project'),
      db,
      readDb: { close: () => { calls.push('close:readDb'); } },
      internalDb: null, sessionDb: null, federationDb: null, federationReadDb: null, fileWatcher: null,
      sessionManager: { shutdownSessions: () => { calls.push('flush'); flush(); } },
      signalDeregister: () => { calls.push('deregister'); },
    } as unknown as SAMSPluginState;
    return { state, calls };
  }

  test('a failed session flush no longer stops the checkpoint and the closes', () => {
    const { state, calls } = fakeState(() => { throw new Error('flush failed'); });
    shutdownPlugin(state);
    expect(calls).toEqual(['deregister', 'flush', 'exec:PRAGMA wal_checkpoint(TRUNCATE)', 'close:readDb', 'close:db']);
    expect(state.initialized).toBe(false);
  });

  test('a second call is a no-op; the instance leaves the signal record first, once', () => {
    const { state, calls } = fakeState(() => {});
    shutdownPlugin(state);
    const first = [...calls];
    shutdownPlugin(state);
    expect(calls).toEqual(first);
    expect(calls.filter(c => c === 'deregister')).toHaveLength(1);
    expect(calls[0]).toBe('deregister');
  });
});
