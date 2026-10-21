/**
 * CP-stm-092 P1 (G1): the restore steps at the publication boundary, through the same functions
 * scripts/restore-backup.ts calls (scripts/restore-steps.ts).
 *
 * The operator script has no pause hook. `prepareRestore` ends after the final pre-rename checks and
 * `publishRestore` starts with the rename, so a test can put a real opener (a separate process,
 * opening through SAMS's openDatabase) exactly where an OpenCode window started during a restore
 * would be: after the gate has closed and before the rename.
 *
 * - Windows: the rename is refused and the live file is intact.
 * - Linux/macOS: the rename succeeds; an opener that wrote leaves its -wal/-shm beside the restored
 *   file, so the post-replacement sidecar check fails loudly, and a re-run with every window closed
 *   completes. An opener that has not written when the check runs is not seen: that arm documents the
 *   residual (CP-stm-092 6.2 D1); it is not a pass.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  checkBeforePublication, prepareRestore, publishRestore, type RestorePlan, type RestoreReporter,
} from '../../scripts/restore-steps.js';
import {
  makeDamagedDb, makeProbeDb, probeValues, spawnHolder, spawnReadyHolder, waitForFileSync, type Holder,
} from '../fixtures/restore-test-helpers.js';

let projectDir: string;
const holders: Holder[] = [];

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), 'sams-restore-steps-test-'));
});

afterEach(async () => {
  for (const h of holders.splice(0)) await h.kill();
  try { rmSync(projectDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const liveDb = () => join(projectDir, '.state', 'sams.db');
const backupDir = () => join(projectDir, '.state', 'backups');

function capture(onWarn?: (line: string) => void): RestoreReporter & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: line => { lines.push(line); },
    warn: line => { lines.push(line); onWarn?.(line); },
    error: line => { lines.push(line); },
  };
}

function plan(overrides: Partial<RestorePlan> = {}): RestorePlan {
  const source = join(projectDir, 'backup.db');
  if (!existsSync(source)) makeProbeDb(source, 'delete', ['restored']);
  mkdirSync(backupDir(), { recursive: true });
  return {
    dbPath: liveDb(), sourcePath: source, backupDir: backupDir(),
    federation: false, noSafetyCopy: false, confirmClosed: false, ...overrides,
  };
}

function holder(): Holder {
  const h = spawnHolder(projectDir);
  holders.push(h);
  return h;
}

describe('CP-stm-092 P1: the final pre-rename check', () => {
  beforeEach(() => mkdirSync(join(projectDir, '.state'), { recursive: true }));

  test('nothing beside the database passes', () => {
    expect(checkBeforePublication(liveDb())).toEqual({ ok: true });
  });

  test('a journal whose first 8 bytes are zero is inactive and removed', () => {
    writeFileSync(liveDb() + '-journal', Buffer.concat([Buffer.alloc(8, 0), Buffer.from('trailing bytes are not read')]));
    expect(checkBeforePublication(liveDb())).toEqual({ ok: true });
    expect(existsSync(liveDb() + '-journal')).toBe(false);
  });

  test('an empty journal is inactive and removed', () => {
    writeFileSync(liveDb() + '-journal', Buffer.alloc(0));
    expect(checkBeforePublication(liveDb())).toEqual({ ok: true });
    expect(existsSync(liveDb() + '-journal')).toBe(false);
  });

  // Confusable cases the rule refuses: a hot header, and one whose first byte alone is zero (SQLite
  // would call that inactive; the eight-byte rule is deliberately stricter, CP-stm-092 v0.3 review 2.2).
  for (const header of ['d9d505f920a163d7', '00d505f920a163d7', '0000000000000001']) {
    test(`a journal starting ${header} is refused and kept`, () => {
      writeFileSync(liveDb() + '-journal', Buffer.from(header + '00'.repeat(504), 'hex'));
      const result = checkBeforePublication(liveDb());
      expect(result.ok).toBe(false);
      expect((result as { message: string }).message).toBe(`✗ ${liveDb()}-journal is not confirmed inactive (its first 8 bytes are not zero) after the database was opened; the restore cannot continue safely. Nothing was replaced.`);
      expect(readFileSync(liveDb() + '-journal').subarray(0, 8).toString('hex')).toBe(header);
    });
  }

  for (const suffix of ['-wal', '-shm']) {
    test(`a ${suffix} that appeared after the gate closed is refused and kept`, () => {
      writeFileSync(liveDb() + suffix, Buffer.alloc(32, 1));
      const result = checkBeforePublication(liveDb());
      expect(result.ok).toBe(false);
      expect((result as { message: string }).message).toContain(`${liveDb()}${suffix} appeared after the database was checked`);
      expect(existsSync(liveDb() + suffix)).toBe(true);
    });
  }
});

describe('CP-stm-092 P1: an opener between the gate closing and the rename', () => {
  for (const op of ['write', 'update'] as const) {
    test(`a window that opens and ${op}s before the rename does not silently undo the restore`, async () => {
      makeProbeDb(liveDb(), 'wal', ['prestate']);
      const out = capture();
      const prepared = prepareRestore(plan(), out);
      expect(prepared).not.toBeNull();
      expect(readdirSync(join(projectDir, '.state')).sort()).toEqual(['backups', 'sams.db', 'sams.db.restore-tmp']);

      const racer = holder();
      expect((await racer.send(`open-project ${liveDb()}`)).ok).toBe(true);
      expect((await racer.send(`${op} racer-${op}`)).ok).toBe(true);

      const published = publishRestore(prepared!, out);
      expect(published).toBe(false);
      expect(existsSync(liveDb() + '.restore-tmp')).toBe(false);
      const safety = readdirSync(backupDir()).filter(name => name.startsWith('sams-pre-restore-'));
      expect(safety).toHaveLength(1);
      expect(probeValues(join(backupDir(), safety[0]!))).toEqual(['prestate']);

      if (process.platform === 'win32') {
        // The open file cannot be replaced: the live database keeps its state and the racer's write.
        expect(out.lines.join('\n')).toContain('✗ Restore failed: ');
        expect(out.lines.join('\n')).toContain(`Another window probably opened the database during the restore. The live database was not replaced; the safety copy is ${safety[0]}.`);
        expect((await racer.send('close')).ok).toBe(true);
        expect(probeValues(liveDb())).toEqual(op === 'write' ? ['prestate', 'racer-write'] : ['racer-update']);
        return;
      }
      // POSIX: the rename succeeded and the racer's sidecars sit beside the restored file.
      expect(out.lines.join('\n')).toContain(`✗ Another process used ${liveDb()} during the restore (its -wal, -shm file(s) are present beside the restored database), so the restored data may have been overlaid. Close every window, start none, then run the restore again. The safety copy is ${safety[0]}.`);
      expect((await racer.send('close')).ok).toBe(true);

      // Re-run with every window closed: it completes.
      const rerun = capture();
      const again = prepareRestore(plan(), rerun);
      expect(again).not.toBeNull();
      expect(publishRestore(again!, rerun)).toBe(true);
      expect(probeValues(liveDb())).toEqual(['restored']);
    });
  }

  test.skipIf(process.platform === 'win32')('POSIX residual: an opener that has not written when the check runs is not detected (documents the residual; not a pass)', async () => {
    makeProbeDb(liveDb(), 'wal', ['prestate']);
    const out = capture();
    const prepared = prepareRestore(plan(), out);
    expect(prepared).not.toBeNull();
    // A non-SAMS opener that reads but has not written: in DELETE mode (after the fold) it leaves no
    // sidecar, so nothing distinguishes it at the check.
    const racer = holder();
    expect((await racer.send(`open-raw ${liveDb()}`)).ok).toBe(true);
    expect((await racer.send('read')).ok).toBe(true);
    expect(publishRestore(prepared!, out)).toBe(true);
    expect(out.lines).toContain('  ✓ Restored database integrity verified');
    expect((await racer.send('close')).ok).toBe(true);
  });
});

describe('CP-stm-092 P1: damaged data, then a window opens before the re-gate', () => {
  test('a BUSY result at the re-gate refuses: the safety copy exists and nothing else changed', () => {
    makeDamagedDb(liveDb());
    const before = readFileSync(liveDb());
    const ready = join(projectDir, 'holder-ready');
    // The raw-copy warning is reported after the gate has closed: start a SAMS opener there.
    const out = capture(line => {
      if (!line.includes('Falling back to raw file copy')) return;
      holders.push(spawnReadyHolder(projectDir, 'open-project', liveDb(), ready));
      expect(waitForFileSync(ready)).toBe('ready');
    });

    const prepared = prepareRestore(plan(), out);

    expect(prepared).toBeNull();
    const text = out.lines.join('\n');
    expect(text).toContain('VACUUM INTO failed');
    expect(text).toContain('✓ Safety copy created (raw copy): ');
    const safety = readdirSync(backupDir()).filter(name => name.startsWith('sams-pre-restore-') && name.endsWith('.db'));
    expect(safety).toHaveLength(1);
    expect(text).toContain(`✗ ${liveDb()} is open in another OpenCode window. Close every window using this project, then retry. The safety copy ${safety[0]} was made; nothing else was changed.`);
    expect(readFileSync(liveDb())).toEqual(before);
    expect(existsSync(liveDb() + '.restore-tmp')).toBe(false);
  });
});
