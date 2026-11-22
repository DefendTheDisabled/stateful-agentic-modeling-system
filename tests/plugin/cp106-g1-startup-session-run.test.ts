/**
 * CP-stm-106 G1 R-1 / M1 on the native session-index runner (release E1-B rebind).
 *
 * The v1 mechanism this file pinned is gone. initializePlugin no longer schedules a 100 ms startup run, no longer wraps
 * the recovery runtime's session runner in a startup-attempted latch, and no longer builds createSessionIndexRunner
 * (src/session/session-index-run.ts is retired); an initializer without a host session runtime has no session store and
 * a stub runner. The defect class it guarded is live in v2: a startup demand must not be lost because another holder (a
 * pending-only recovery drain in this window or a peer) owns the shared 'session-index-run' key.
 *
 * In v2 the runner is createSessionIndexer (src/host/v2/session-index.ts). start('startup') records the demand (scan)
 * before it tries the key; a blocked kick answers 'background_running'; and onSingleFlightRelease re-kicks from a 1 ms
 * 'session-index-handoff' when the key is released while a demand remains.
 *
 * Arms (a bare registry lease stands for the holder, so the arms differ only in what the holder declared, as the v1 M1
 * arms did):
 *   - control: no holder, the startup run indexes the offline message at once;
 *   - holder declares 'pending_only', and holder declares nothing: start('startup') answers 'background_running', nothing
 *     is indexed while the key is held, and the startup demand is served after the release.
 *
 * Not carried. The v1 arm in which a holder declaring a full run suppressed a second full run has no v2 counterpart:
 * v2 holders declare 'v2' or 'pending_only', and the release handoff re-kicks whenever a demand remains. And the v1 R-1
 * integration with a slow embedder and certified pending rows is not rebuilt: tests/host/v2/p7-index.test.ts
 * 'P7 pending drain releases after one batch so live indexing can proceed with pending work left' covers a pending drain
 * holding the key while live demand arrives, but not a startup demand (scan), which these arms do.
 *
 * Author: Partner-Opus 2026-10-26 (CP-stm-106 G1); rebound to the native runner for release E1-B.
 */

import { describe, test, expect } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SAMSPluginState } from '../../src/plugin/index.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { Activation } from '../../src/host/v2/activation.js';
import { createSessionIndexer, indexProgress } from '../../src/host/v2/session-index.js';
import { tryAcquireSingleFlight } from '../../src/core/single-flight-registry.js';
import { getCurrentIsolationLayout } from '../isolation/harness.js';
import { createTestDb, cleanupDb } from '../fixtures/test-helpers.js';
import { migratedDb, arrange } from '../fixtures/cp108-families.js';
import { ensureSessionFTS } from '../session/session-test-helpers.js';
import { v2Database, seedSession, seedMessage } from '../host/v2/fixtures/v2-db.js';

const VEC_AVAILABLE = (() => {
  const probe = createTestDb();
  const v = probe.vecAvailable;
  cleanupDb(probe.db);
  return v;
})();

const count = (db: Database, sql: string): number => db.query<{ c: number }, []>(sql).get()!.c;

async function waitFor(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const PROJECT = 'C:/repository/sub-a';
const MARKER = 'wombatcatchup';

/** The native runner's fixture, built the way tests/host/v2/p7-index.test.ts builds its own. */
function fixture(suffix: string) {
  const root = join(getCurrentIsolationLayout().workspace, `cp106-g1-native-${suffix}-${crypto.randomUUID().slice(0, 8)}`);
  mkdirSync(root, { recursive: true });
  const host = v2Database(join(root, 'host.db'));
  const db = migratedDb();
  host.exec(`CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY,seq INTEGER);
    CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE _acf_message_update(id TEXT PRIMARY KEY,session_id TEXT,seq INTEGER);
    CREATE TABLE _acf_session_history(session_id TEXT PRIMARY KEY,generation TEXT,removed_seq INTEGER);`);
  ensureSessionFTS(db);
  const activation = new Activation(root);
  const state = {
    db, readDb: db, dbPath: join(root, 'sams.db'), projectPath: PROJECT, vecAvailable: true,
    embeddingProvider: null, backgroundEmbeddingProvider: null, resolvedConfig: CONFIG_DEFAULTS,
    federation: { current: { state: 'disabled' } }, federationDb: null, federationReadDb: null,
  } as unknown as SAMSPluginState;
  for (const [key, value] of [['project_name', 'cp106-g1'], ['project_uuid', 'cp106-g1'], ['backup_change_counter', '0']]) {
    db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES (?,?)').run(key!, value!);
  }
  arrange(db, 'sessions', 'active');
  return {
    host, db, state, activation,
    close: async () => { await activation.cleanup(); host.close(); db.close(); },
  };
}

describe.skipIf(!VEC_AVAILABLE)('CP-stm-106 G1 R-1 / M1 - a startup demand waits for the shared session-index key', () => {
  for (const holder of ['none', 'pending_only', 'undeclared'] as const) {
    test(holder === 'none'
      ? 'control: no holder, the startup run indexes the offline message at once'
      : `holder declares ${holder === 'undeclared' ? 'nothing' : holder}: the startup demand is deferred, then served after the release`, async () => {
      const f = fixture(holder);
      try {
        // A message OpenCode wrote while no SAMS window ran: only a startup (or maintenance) catch-up indexes it.
        seedSession(f.host, 'ses_offline');
        seedMessage(f.host, 'ses_offline', 1, 'user', { text: `An offline message about the ${MARKER}.` }, 'msg_offline');
        const indexed = (): number => count(f.db, `SELECT COUNT(*) AS c FROM session_content_fts WHERE content LIKE '%${MARKER}%'`);
        const runner = createSessionIndexer(f.state, f.activation, () => f.host);
        const peer = holder === 'none'
          ? null
          : tryAcquireSingleFlight('session-index-run', f.state.dbPath, 'test-peer', holder === 'undeclared' ? undefined : holder);
        if (holder !== 'none') expect(peer).not.toBeNull();
        try {
          const started = runner.start('startup');
          if (peer === null) {
            expect(started).toBe('background_started');
            await runner.whenIdle();
          } else {
            expect(started).toBe('background_running');
            // The 1 ms handoff can only fire on a release: nothing is indexed while the key is held.
            await new Promise(resolve => setTimeout(resolve, 300));
            expect(indexed()).toBe(0);
            expect(indexProgress(f.db)?.state).not.toBe('reconciled');
            peer.release();
          }
          await waitFor(
            () => indexed() > 0 && indexProgress(f.db)?.state === 'reconciled',
            'the startup run to index the offline message',
          );
        } finally {
          peer?.release();
        }
      } finally {
        await f.close();
      }
    }, 30_000);
  }
});
