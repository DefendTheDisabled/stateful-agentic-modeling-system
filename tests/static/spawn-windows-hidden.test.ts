/**
 * Child processes SAMS starts are started hidden on Windows.
 *
 * The named failure: on Windows, a console program started by a process that has no console of
 * its own opens a new, visible window unless it is started hidden. OpenCode v2's daily service has
 * no console, and SAMS runs inside it. An unhidden spawn therefore flashes a window that can take
 * the keyboard focus while the user types, so keystrokes land in it (Sean, 2026-11-26). The
 * broker's interpreter probe (`client.ts`, at every election and repair) and the model-setup
 * extractor (`place.ts`) were such spawns. Bun maps `windowsHide` to libuv's
 * UV_PROCESS_WINDOWS_HIDE, which for a child whose stdio is piped or ignored launches it with
 * CREATE_NO_WINDOW, so no window is created at all.
 *
 * Scope: every `Bun.spawn` / `Bun.spawnSync` call and every `node:child_process` spawn, exec,
 * execFile, fork, spawnSync, execSync or execFileSync call in `src`, found with the TypeScript
 * parser; its effective top-level options object must carry `windowsHide: true`. `Bun.$` is
 * refused outright, since it takes no such option. Out of scope, stated rather than assumed:
 * native launches through FFI (`adapter-win32.ts` creates the broker supervisor with
 * CREATE_NO_WINDOW), Worker threads, the terminal-run CLI scripts under `scripts/`, and calls
 * through an alias or a wrapper (`const s = Bun.spawn`), which the scanner does not follow.
 *
 * Exempt, each with its reason:
 * - `embedding/broker/worker-host.ts`: runs inside the broker supervisor, which
 *   `adapter-win32.ts` starts with CREATE_NO_WINDOW; its children share that windowless console.
 * - `embedding/broker/adapter-linux.ts`: Linux only.
 */

import { describe, test, expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const SRC = resolve(import.meta.dir, '..', '..', 'src');

const EXEMPT: ReadonlyMap<string, string> = new Map([
  ['embedding/broker/worker-host.ts', 'inside the CREATE_NO_WINDOW broker supervisor'],
  ['embedding/broker/adapter-linux.ts', 'Linux only'],
]);

const CHILD_PROCESS_CALLS = new Set(['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']);

type Site = { line: number; call: string; hidden: boolean };

/** True when the options object literal has a top-level `windowsHide: true` that nothing later can
 *  override: a spread or a computed key after it voids it, since either may set windowsHide. */
function hidesWindow(options: ts.Expression | undefined): boolean {
  if (!options || !ts.isObjectLiteralExpression(options)) return false;
  let hidden = false;
  for (const property of options.properties) {
    if (ts.isSpreadAssignment(property) || (property.name && ts.isComputedPropertyName(property.name))) { hidden = false; continue; }
    if (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === 'windowsHide') {
      hidden = ts.isPropertyAssignment(property) && property.initializer.kind === ts.SyntaxKind.TrueKeyword;
    }
  }
  return hidden;
}

/** `Bun.spawn` / `Bun.spawnSync`, matched structurally, so spacing or a line break cannot hide it. */
function bunLaunch(expression: ts.Expression): string | undefined {
  if (!ts.isPropertyAccessExpression(expression) || !ts.isIdentifier(expression.expression)) return undefined;
  if (expression.expression.text !== 'Bun') return undefined;
  const name = expression.name.text;
  return name === 'spawn' || name === 'spawnSync' ? `Bun.${name}` : undefined;
}

/** Every process launch the scope names, with whether it is started hidden. */
export function spawnSites(source: string): Site[] {
  const file = ts.createSourceFile('scan.ts', source, ts.ScriptTarget.Latest, true);
  const childProcessNames = new Map<string, string>();
  const childProcessModules = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!['node:child_process', 'child_process'].includes(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause?.name) childProcessModules.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) childProcessModules.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (CHILD_PROCESS_CALLS.has(imported)) childProcessNames.set(element.name.text, imported);
      }
    }
  }
  /** A node:child_process launch: a named import called directly, or `<module>.<call>` on a namespace or default import. */
  const childProcessLaunch = (expression: ts.Expression): string | undefined => {
    if (ts.isIdentifier(expression)) return childProcessNames.get(expression.text);
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)
      && childProcessModules.has(expression.expression.text) && CHILD_PROCESS_CALLS.has(expression.name.text)) {
      return expression.name.text;
    }
    return undefined;
  };
  const sites: Site[] = [];
  const line = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node) && ts.isPropertyAccessExpression(node.tag)
      && ts.isIdentifier(node.tag.expression) && node.tag.expression.text === 'Bun' && node.tag.name.text === '$') {
      sites.push({ line: line(node), call: 'Bun.$', hidden: false });
    }
    if (ts.isCallExpression(node)) {
      const bun = bunLaunch(node.expression);
      const child = bun === undefined ? childProcessLaunch(node.expression) : undefined;
      if (bun !== undefined) {
        const [first, second] = node.arguments;
        const options = first && ts.isObjectLiteralExpression(first) ? first : second;
        sites.push({ line: line(node), call: bun, hidden: hidesWindow(options) });
      } else if (child !== undefined) {
        const options = node.arguments.find((arg, index) => index > 0 && ts.isObjectLiteralExpression(arg));
        sites.push({ line: line(node), call: child, hidden: hidesWindow(options) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return sites;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith('.ts') ? [full] : [];
  });
}

describe('child processes are started hidden on Windows', () => {
  test('the scanner tells a hidden launch from an unhidden one', () => {
    expect(spawnSites("Bun.spawn(['x'], { cwd: c, windowsHide: true })")).toEqual([{ line: 1, call: 'Bun.spawn', hidden: true }]);
    expect(spawnSites("Bun.spawn(['x'], {\n  cwd: f(a),\n  stdin: 'ignore' })")).toEqual([{ line: 1, call: 'Bun.spawn', hidden: false }]);
    // The reviewer's false pass, false failure and skipped call (from the review session).
    expect(spawnSites("Bun.spawn(['x'], { /* windowsHide: true */ })")[0]?.hidden).toBe(false);
    expect(spawnSites("Bun.spawn([')', 'x'], { windowsHide: true })")[0]?.hidden).toBe(true);
    expect(spawnSites("Bun.spawn (['x'], {})")[0]?.hidden).toBe(false);
    expect(spawnSites("Bun.spawn(['x'], { windowsHide: true, ...rest })")[0]?.hidden).toBe(false);
    expect(spawnSites("Bun.spawn({ cmd: ['x'], windowsHide: true })")[0]?.hidden).toBe(true);
    expect(spawnSites("Bun.spawnSync(['x'], { windowsHide: false })")[0]?.hidden).toBe(false);
    expect(spawnSites("import { spawn as s } from 'node:child_process';\ns('x', [], { windowsHide: true });")[0]?.hidden).toBe(true);
    expect(spawnSites("import { execFile } from 'node:child_process';\nexecFile('x', []);")[0]?.hidden).toBe(false);
    expect(spawnSites('await Bun.$`echo x`;')[0]?.call).toBe('Bun.$');
    // The reviewer's second round: a computed key after windowsHide, spacing, namespace and default imports.
    expect(spawnSites("Bun.spawn(['x'], { windowsHide: true, [key]: false })")[0]?.hidden).toBe(false);
    expect(spawnSites("Bun .spawn(['x'], {})")[0]?.call).toBe('Bun.spawn');
    expect(spawnSites("import * as cp from 'node:child_process';\ncp.spawn('x', [], {});")[0]?.hidden).toBe(false);
    expect(spawnSites("import cp from 'child_process';\ncp.execFile('x', [], { windowsHide: true });")[0]?.hidden).toBe(true);
  });

  test('every process launch in src is started hidden, apart from the named exemptions', () => {
    const unhidden: string[] = [];
    let seen = 0;
    for (const file of sourceFiles(SRC)) {
      const rel = relative(SRC, file).replaceAll('\\', '/');
      if (EXEMPT.has(rel)) continue;
      for (const site of spawnSites(readFileSync(file, 'utf8'))) {
        seen++;
        if (!site.hidden) unhidden.push(`${rel}:${site.line} ${site.call}`);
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
