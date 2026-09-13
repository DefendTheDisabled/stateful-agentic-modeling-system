/**
 * The static import-closure walker, shared by every purity arm that needs one.
 *
 * ## Why this is a fixture rather than a helper inside one test file
 *
 * The walker was written for `tests/static/embedding-broker-supervisor-purity.test.ts` and
 * exported from it. CP-063 Phase D needed the same instrument for a second population — the
 * plugin entrypoint's load-time closure — and importing it across `.test.ts` files would have
 * re-registered the exporting file's `describe` blocks in the importing file's run, inflating
 * the suite count and putting the same test names in two places. There is no precedent for
 * that import shape anywhere under `tests/`, and the failing-name enumeration CP-063 reports
 * against depends on names being unique.
 *
 * Copying the walker instead would have produced two instruments that can drift, which is
 * worse than either: the supervisor arm's calibration would no longer be evidence about the
 * walker the host arm uses. One module, imported by both, keeps a single calibrated
 * instrument — and the calibration arms in the supervisor test are what establish that this
 * code discriminates depth, mention-versus-use, and prefix over-reach.
 *
 * ## What it establishes, and what it cannot
 *
 * It resolves SAMS-authored relative specifiers with the `.js` → `.ts` mapping the source tree
 * uses, records bare package specifiers without traversing into them, and treats an
 * unresolvable specifier as a hard failure rather than an invisible gap. It says nothing about
 * what a process actually loads at runtime — a module can sit in a closure and never execute
 * a governed import. Runtime residency is a separate property with a separate instrument.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** POSIX-style, package-relative. Evidence discipline: no absolute path is ever asserted. */
export function rel(absolute: string): string {
  return relative(PACKAGE_ROOT, absolute).split(sep).join('/');
}

/**
 * Every module-specifier node this source resolves, via the TypeScript AST.
 *
 * The same construction `tests/static/embedding-module-ownership.test.ts` uses, and for the
 * same reason its AUDIT R-07 note gives: a regex cannot *see* a computed or interpolated
 * specifier, so it fails silently on exactly the construct that could introduce the module a
 * census exists to exclude. An AST cannot resolve those either — nothing static can — but it
 * can detect their presence, which {@link Closure.unresolvable} turns into a hard failure.
 */
export function specifierNodes(code: string, followDynamic = true): ts.Node[] {
  const file = ts.createSourceFile('purity.ts', code, ts.ScriptTarget.Latest, true);
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      nodes.push(node.moduleSpecifier);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const dynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const cjsRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if (followDynamic && (dynamicImport || cjsRequire) && node.arguments.length > 0) {
        nodes.push(node.arguments[0]!);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return nodes;
}

export interface Closure {
  /** Package-relative `.ts` paths reached, including the roots. */
  readonly files: string[];
  /** Bare package specifiers reached (not traversed further). */
  readonly packages: string[];
  /** Specifier expressions no static pass can resolve. Non-empty is a hard failure. */
  readonly unresolvable: string[];
}

export type SourceReader = (absolutePath: string) => string;

export const readFromDisk: SourceReader = (p) => readFileSync(p, 'utf8');

export interface ClosureOptions {
  /**
   * Follow `import()` / `require()` edges as well as static ones. **Default `true`** — the
   * behaviour every arm written before pass 10 relied on, preserved so this option cannot
   * silently narrow an existing population.
   *
   * `false` gives the **load-time** closure: what a process pays merely for importing the
   * roots. That distinction is the whole of item 21's client claim after §4.3's auto-start
   * landed — `client.ts` names `./adapter-win32.js`, which `dlopen`s kernel32 at module
   * scope, and the property that keeps an ordinary connect FFI-free is that the specifier is
   * reached only from inside a dynamic import. A single-mode walker cannot express that: it
   * either misses the edge entirely or cannot distinguish it from a static one.
   *
   * CP-063 Phase D relies on the same distinction for the plugin host: `write/embedding.ts`
   * reaches the ORT-resident core through `import('./embedding-core.js')`, so the core is in
   * the full closure and deliberately absent from the load-time one.
   */
  readonly followDynamic?: boolean;
}

/**
 * Transitive static import closure from `roots`.
 *
 * Relative specifiers are resolved with the `.js` → `.ts` mapping the source tree uses;
 * `node:`/`bun:` builtins are ignored; bare specifiers are **recorded and not traversed**,
 * because a package's own internals are outside SAMS's authorship and the property under test
 * is whether SAMS reaches the package at all.
 *
 * `read` is injected solely so a seeded control can alter one file's bytes and take the
 * identical path. Nothing on disk is modified.
 */
export function computeClosure(
  roots: readonly string[],
  read: SourceReader = readFromDisk,
  options: ClosureOptions = {},
): Closure {
  const followDynamic = options.followDynamic ?? true;
  const files = new Set<string>();
  const packages = new Set<string>();
  const unresolvable: string[] = [];
  const queue = [...roots];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (files.has(current)) continue;
    files.add(current);

    const source = read(current);
    for (const node of specifierNodes(source, followDynamic)) {
      if (!ts.isStringLiteralLike(node)) {
        unresolvable.push(`${rel(current)}: ${node.getText()}`);
        continue;
      }
      const specifier = node.text;
      if (specifier.startsWith('node:') || specifier.startsWith('bun:')) continue;
      if (!specifier.startsWith('.')) { packages.add(specifier); continue; }

      const target = resolve(dirname(current), specifier).replace(/\.js$/u, '.ts');
      // A relative specifier that does not resolve to a real file is itself a gap: it would
      // silently prune a whole subtree from the closure. Recorded rather than skipped —
      // §16.7's rule that a check which never ran is not a negative result.
      if (!existsSync(target)) { unresolvable.push(`${rel(current)}: unresolved ${specifier}`); continue; }
      queue.push(target);
    }
  }

  return { files: [...files].map(rel).sort(), packages: [...packages].sort(), unresolvable };
}

/**
 * Governed model packages, matched the way the ownership census matches them.
 *
 * `onnxruntime-` is a PREFIX so a future `onnxruntime-web`/`onnxruntime-genai` is caught
 * without an edit here, while `onnxruntime-node-shim` — a different package sharing the
 * prefix — is not. Both directions are calibrated by the arms that use this.
 */
export const GOVERNED_PACKAGES = ['@huggingface/transformers'] as const;
export const GOVERNED_PACKAGE_PREFIXES = ['onnxruntime-'] as const;

export function isGovernedPackage(specifier: string): boolean {
  if ((GOVERNED_PACKAGES as readonly string[]).some(
    (p) => specifier === p || specifier.startsWith(`${p}/`))) return true;
  return GOVERNED_PACKAGE_PREFIXES.some((prefix) => specifier.startsWith(prefix));
}

/** Convenience root: `join(PACKAGE_ROOT, ...segments)`. */
export function sourcePath(...segments: string[]): string {
  return join(PACKAGE_ROOT, ...segments);
}
