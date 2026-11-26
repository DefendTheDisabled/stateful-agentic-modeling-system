/**
 * Child processes SAMS starts are started hidden on Windows.
 *
 * The named failure: on Windows, a console program started by a process that has no console of
 * its own opens a new, visible window unless it is started hidden. OpenCode v2's daily service has
 * no console, and SAMS runs inside it. An unhidden spawn therefore flashes a window that can take
 * the keyboard focus while the user types, so keystrokes land in it (Sean, 2026-11-26). The
 * broker's interpreter probe (`client.ts`, at every election and repair) and the model-setup
 * extractor (`place.ts`) were such spawns.
 *
 * Static, because the property is the option passed to `Bun.spawn`; a behavioural check would need
 * a console-less parent on Windows and a window observer. A failure names the file and line.
 *
 * Exempt, each with its reason:
 * - `embedding/broker/worker-host.ts`: runs inside the broker supervisor, which
 *   `adapter-win32.ts` starts with CREATE_NO_WINDOW; its children share that windowless console.
 * - `embedding/broker/adapter-linux.ts`: Linux only.
 */

import { describe, test, expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const SRC = resolve(import.meta.dir, '..', '..', 'src');

const EXEMPT: ReadonlyMap<string, string> = new Map([
  ['embedding/broker/worker-host.ts', 'inside the CREATE_NO_WINDOW broker supervisor'],
  ['embedding/broker/adapter-linux.ts', 'Linux only'],
]);

/** Each `Bun.spawn(` call: its line and whether its argument text names `windowsHide: true`. */
export function spawnSites(source: string): { line: number; hidden: boolean }[] {
  const sites: { line: number; hidden: boolean }[] = [];
  const pattern = /Bun\.spawn\(/g;
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    let depth = 0;
    let end = match.index + match[0].length - 1;
    for (; end < source.length; end++) {
      const ch = source[end];
      if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth === 0) break; }
    }
    const call = source.slice(match.index, end + 1);
    sites.push({ line: source.slice(0, match.index).split('\n').length, hidden: /windowsHide:\s*true/.test(call) });
  }
  return sites;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith('.ts') ? [full] : [];
  });
}

describe('child processes are started hidden on Windows', () => {
  test('the scanner tells a hidden spawn from an unhidden one', () => {
    expect(spawnSites("Bun.spawn(['x'], { cwd: c, windowsHide: true })")).toEqual([{ line: 1, hidden: true }]);
    expect(spawnSites("Bun.spawn(['x'], {\n  cwd: f(a),\n  stdin: 'ignore' })")).toEqual([{ line: 1, hidden: false }]);
  });

  test('every Bun.spawn in src passes windowsHide: true, apart from the named exemptions', () => {
    const unhidden: string[] = [];
    let seen = 0;
    for (const file of sourceFiles(SRC)) {
      const rel = relative(SRC, file).replaceAll('\\', '/');
      if (EXEMPT.has(rel)) continue;
      for (const site of spawnSites(readFileSync(file, 'utf8'))) {
        seen++;
        if (!site.hidden) unhidden.push(`${rel}:${site.line}`);
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(unhidden).toEqual([]);
  });

  test('each exemption still names a file that spawns', () => {
    for (const rel of EXEMPT.keys()) {
      expect(spawnSites(readFileSync(join(SRC, rel), 'utf8')).length).toBeGreaterThan(0);
    }
  });
});
