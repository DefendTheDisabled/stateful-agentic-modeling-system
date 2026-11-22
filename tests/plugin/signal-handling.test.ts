/**
 * CP-stm-092 P4 (G4) after the v1 signal registry: the explicit shutdown contract.
 *
 * Retired with the v1 plugin entry (release E1-B): the process-global SIGINT/SIGTERM record
 * (src/plugin/signal-registry.ts, registerSignalCleanup), the per-instance beforeExit and signal wiring that sat in
 * samsPlugin, and every child-process arm that drove them (tests/fixtures/signal-child.ts). No module under src/
 * handles SIGINT or SIGTERM for the plugin any more: the v2 host owns process signals and disposes each activation, and
 * src/cli/model-setup.ts keeps its own interrupt handling. The disposal path is exercised through real setup in
 * tests/host/v2 (for example p5-templates.test.ts P5-T4 and p6-outage.test.ts 'P6-T1: real setup attaches before
 * initialization and Cleanup removes RPC and router routes'), not through signals.
 *
 * What remains is shutdownPlugin(state) itself, which the v2 activation still calls
 * (src/host/v2/server.ts: activation.own('runtime:...', () => shutdownPlugin(state))): a failed session flush does not
 * stop the checkpoint and the closes, and a repeated call is a no-op.
 */

import { describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';

const ROOT = resolve(import.meta.dir, '../..');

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
    } as unknown as SAMSPluginState;
    return { state, calls };
  }

  test('a failed session flush no longer stops the checkpoint and the closes', () => {
    const { state, calls } = fakeState(() => { throw new Error('flush failed'); });
    shutdownPlugin(state);
    expect(calls).toEqual(['flush', 'exec:PRAGMA wal_checkpoint(TRUNCATE)', 'close:readDb', 'close:db']);
    expect(state.initialized).toBe(false);
  });

  test('a second call is a no-op: the instance is closed on entry, once', () => {
    const { state, calls } = fakeState(() => {});
    shutdownPlugin(state);
    const first = [...calls];
    shutdownPlugin(state);
    expect(calls).toEqual(first);
    expect(calls.filter(c => c === 'flush')).toHaveLength(1);
    expect(calls[0]).toBe('flush');
  });
});
