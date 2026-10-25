/** Read-only exact-ca56 module graph for U1. Only import coordinates are rewritten. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { createIsolatedTestDir } from './isolation-paths.js';

export const CP106_ROLLBACK_BASE = 'ca56ea01b2ec6dbd8c6139db8ebeb071a9b4c840';
const repository = join(import.meta.dir, '..', '..');
export function ca56Source(path: string): string {
  if (!/^(src|scripts)\/[\w./-]+$/.test(path) || path.includes('..')) throw new Error('invalid legacy source path');
  return execFileSync('git', ['show', `${CP106_ROLLBACK_BASE}:${path}`], {
    cwd: repository, encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024,
  });
}

export function ca56Modules(expose: Readonly<Record<string, readonly string[]>> = {}): (name: string) => Promise<any> {
  const root = createIsolatedTestDir('cp106-ca56-');
  writeFileSync(join(root, 'owner.json'), JSON.stringify({ purpose: 'CP106 U1 exact old code, no production data', base: CP106_ROLLBACK_BASE }));
  const written = new Set<string>();
  function materialize(name: string): string {
    const target = join(root, name);
    if (written.has(name)) return target;
    written.add(name); // break cyclic imports without substituting candidate source
    let raw = ca56Source(name);
    if (name.endsWith('.ts')) {
      const ast = ts.createSourceFile(name, raw, ts.ScriptTarget.Latest, true);
      const edits: Array<{ start: number; end: number; text: string }> = [];
      function visit(node: ts.Node): void {
        let specifier: ts.Expression | undefined;
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
        if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
          || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) specifier = node.arguments[0];
        if (specifier && ts.isStringLiteral(specifier) && !/^(node:|bun(?::|$))/.test(specifier.text)) {
          const dependency = specifier.text.startsWith('.')
            ? materialize(posix.normalize(posix.join(posix.dirname(name), specifier.text.replace(/\.js$/, '.ts'))))
            : Bun.resolveSync(specifier.text, repository);
          edits.push({ start: specifier.getStart(ast), end: specifier.end, text: JSON.stringify(pathToFileURL(dependency).href) });
        }
        ts.forEachChild(node, visit);
      }
      visit(ast);
      for (const edit of edits.sort((a, b) => b.start - a.start)) raw = raw.slice(0, edit.start) + edit.text + raw.slice(edit.end);
      if (expose[name]) raw += `\nexport { ${expose[name].join(', ')} };\n`; // expose an unchanged internal writer body
    }
    mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, raw, { flag: 'wx' });
    return target;
  }
  return name => import(pathToFileURL(materialize(name)).href);
}
