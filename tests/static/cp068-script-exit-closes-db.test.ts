/**
 * CP-068 F-3 — every exit path in the operator scripts closes the database first.
 *
 * `process.exit()` does not unwind the stack, so a trailing `finally { db.close() }` never
 * runs on a normal exit path. Both scripts therefore route every exit through `closeDb()`.
 *
 * Why this is a STATIC assertion rather than a behavioural one: the property is externally
 * unobservable. Process exit releases file handles regardless, and a control database
 * closed explicitly retains its `-wal` exactly as an unclosed one does, so a spawn-based
 * test cannot distinguish the two. The alternative — an in-process observation hook — is
 * production scaffolding for a test, which §1.6 rejects.
 *
 * So this pins the property the fix actually establishes and that IS checkable: *every*
 * `process.exit(` is immediately preceded by `closeDb()`. The residual it retires is the
 * realistic one — a later edit adds an exit site and forgets to close — and a failure names
 * the exact file and line. Inspection does not survive the next edit; this does.
 */

import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SCRIPTS = ['apply-migrations.ts', 'export-session-agents-preimage.ts'] as const;

/** Every `process.exit(` site, with the nearest preceding non-blank, non-comment line. */
function exitSites(source: string): { line: number; text: string; preceding: string }[] {
  const lines = source.split('\n');
  const sites: { line: number; text: string; preceding: string }[] = [];

  for (let i = 0; i < lines.length; i++) {
    // Real call sites only. These scripts document the `process.exit()` / `finally`
    // interaction at length, so prose describing it must not be mistaken for an exit
    // site: skip doc/block-comment lines, and strip any trailing line comment.
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    const code = lines[i].split('//')[0];
    if (!code.includes('process.exit(')) continue;
    let j = i - 1;
    while (j >= 0) {
      const t = lines[j].trim();
      if (t !== '' && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')) break;
      j--;
    }
    sites.push({
      line: i + 1,
      text: lines[i].trim(),
      preceding: j >= 0 ? lines[j].trim() : '<start of file>',
    });
  }
  return sites;
}

describe('CP-068 F-3 — operator scripts close the database on every exit path', () => {
  for (const name of SCRIPTS) {
    test(`${name}: every process.exit( is preceded by closeDb()`, () => {
      const path = resolve(import.meta.dir, '../../scripts', name);
      const source = readFileSync(path, 'utf8');
      const sites = exitSites(source);

      // Positive control on the assertion itself: if the scripts ever stop calling
      // process.exit at all, this test must not silently pass by examining nothing.
      expect(sites.length).toBeGreaterThan(0);

      const offenders = sites.filter(s => !s.preceding.includes('closeDb()'));
      expect(
        offenders.map(o => `${name}:${o.line} — "${o.text}" preceded by "${o.preceding}"`),
      ).toEqual([]);
    });
  }

  test('both scripts define the single closeDb() choke point', () => {
    for (const name of SCRIPTS) {
      const source = readFileSync(resolve(import.meta.dir, '../../scripts', name), 'utf8');
      expect(source).toContain('function closeDb()');
      // The finally block is retained for genuine throws, where it does run.
      expect(source).toContain('} finally {');
    }
  });
});
