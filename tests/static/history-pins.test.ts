/**
 * The commits SAMS's tests, test guide and Git configuration read from this repository's history (`git show
 * <commit>:<path>`, a required checkout HEAD, git blame's ignore list) are listed in tests/history-pins.json with
 * every file that names them. A rewrite of the history gives those commits new IDs, and the maintainers' re-pin
 * moves every listed form together; these checks catch a pin the re-pin missed. A new test that reads a commit
 * from Git needs an entry there. A pin must be in HEAD's own history, not merely present: a repository that keeps an older line's objects
 * would otherwise pass with stale pins. Needs a clone with its full history (not `--depth`).
 * Author: Partner-Opus 2026-11-22T05:50-06:00
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../..');
interface Pin { commit: string; use: string; sites: Record<string, string[]> }
const manifest = JSON.parse(readFileSync(join(ROOT, 'tests/history-pins.json'), 'utf8')) as { pins: Pin[] };
const git = (...args: string[]) => Bun.spawnSync(['git', '-C', ROOT, ...args], { stdout: 'pipe', stderr: 'pipe' });
const named = (text: string, form: string) => new RegExp(`(?<![0-9a-fA-F])${form}(?![0-9a-fA-F])`).test(text);

describe('history pins (tests/history-pins.json)', () => {
  test('each pin is a full commit ID, and each listed form abbreviates it and is named at its site', () => {
    expect(manifest.pins.length).toBeGreaterThan(0);
    for (const pin of manifest.pins) {
      expect(pin.commit).toMatch(/^[0-9a-f]{40}$/);
      for (const [site, forms] of Object.entries(pin.sites)) {
        const text = readFileSync(join(ROOT, site), 'utf8');
        for (const form of forms) {
          expect(form.length, `${site}: ${form}`).toBeGreaterThanOrEqual(7);
          expect(pin.commit.startsWith(form), `${site}: ${form} abbreviates ${pin.commit}`).toBe(true);
          expect(named(text, form), `${site} names ${form}`).toBe(true);
        }
      }
    }
  });

  test('the clone has its full history', () => {
    expect(git('rev-parse', '--is-shallow-repository').stdout.toString().trim()).toBe('false');
  });

  test("every pin is a commit in HEAD's history", () => {
    const missing = manifest.pins
      .filter(pin => git('merge-base', '--is-ancestor', pin.commit, 'HEAD').exitCode !== 0)
      .map(pin => `${pin.commit} (${pin.use})`);
    expect(missing).toEqual([]);
  });
});
