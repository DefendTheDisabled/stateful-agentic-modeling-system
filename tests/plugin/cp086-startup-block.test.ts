/**
 * CP-stm-086 D9 - the startup temporary-connection block is removed: initialization runs no
 * VACUUM (and no TRUNCATE checkpoint for it). §7.3 item 19.
 *
 * The old block VACUUMed whenever the freelist exceeded 100 pages, so a database with a large
 * freelist distinguishes the two: before D9 it comes back with an empty freelist.
 */

import { describe, test, expect, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
import { initializeTestPlugin } from '../fixtures/plugin-test-helpers.js';

let tempDir = '';
let state: SAMSPluginState | null = null;

afterEach(() => {
  if (state) { shutdownPlugin(state); state = null; }
  if (tempDir) { try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('CP-stm-086 D9 - no startup VACUUM or checkpoint block', () => {
  test('a database with a large freelist keeps it through initialization', () => {
    tempDir = join(tmpdir(), `sams-cp086-startup-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });
    state = initializeTestPlugin({ projectPath: tempDir, embeddingProvider: null });
    shutdownPlugin(state);
    state = null;

    const dbPath = join(tempDir, '.state', 'sams.db');
    const raw = new Database(dbPath);
    raw.exec('PRAGMA busy_timeout = 5000');
    raw.exec('CREATE TABLE cp086_junk (b BLOB)');
    const insert = raw.prepare('INSERT INTO cp086_junk (b) VALUES (?)');
    raw.transaction(() => { for (let i = 0; i < 400; i++) insert.run(Buffer.alloc(8 * 1024, i % 251)); })();
    raw.exec('DROP TABLE cp086_junk');
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const freeBefore = (raw.query('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count;
    raw.close();
    expect(freeBefore).toBeGreaterThan(100); // the old block's VACUUM trigger

    state = initializeTestPlugin({ projectPath: tempDir, embeddingProvider: null });
    const freeAfter = (state.db!.query('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count;
    // Initialization may reuse a few free pages; it must not have rewritten the file.
    expect(freeAfter).toBeGreaterThan(100);
    expect(freeAfter).toBeGreaterThan(freeBefore * 0.8);
  });
});
