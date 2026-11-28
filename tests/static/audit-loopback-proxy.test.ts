/**
 * Design audit (triage §3): SAMS's one loopback HTTP request, to llama-server from the engine worker, carries text
 * SAMS embeds. It must never go through a proxy, whatever the process environment says. The engine worker's
 * allowlisted environment carries no proxy variable; the request also passes `proxy: false`, which Bun 1.4.4 honours
 * (an empty string does not). This pins the option on every loopback fetch in src.
 */
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const root = join(import.meta.dir, '..', '..');
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? sources(join(dir, entry.name)) : /\.ts$/.test(entry.name) ? [join(dir, entry.name)] : []);
const loopback = /^(?:https?:\/\/)(?:127\.0\.0\.1|localhost|\[::1\])(?:[:/]|$)/;

function loopbackFetches() {
  const found: Array<{ file: string; init: ts.Expression | undefined; source: ts.SourceFile }> = [];
  for (const file of sources(join(root, 'src'))) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('fetch(')) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
        const url = node.arguments[0];
        const head = url && (ts.isNoSubstitutionTemplateLiteral(url) || ts.isStringLiteral(url) ? url.text
          : ts.isTemplateExpression(url) ? url.head.text : undefined);
        if (head !== undefined && loopback.test(head)) found.push({ file: relative(root, file).replaceAll('\\', '/'), init: node.arguments[1], source });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

test('every loopback fetch in src passes proxy: false', () => {
  const fetches = loopbackFetches();
  expect(fetches.map(item => item.file)).toEqual(['src/embedding/broker/llama-native.ts']);
  for (const { file, init, source } of fetches) {
    expect({ file, object: !!init && ts.isObjectLiteralExpression(init) }).toEqual({ file, object: true });
    const properties = (init as ts.ObjectLiteralExpression).properties;
    const direct = properties.some(property => ts.isSpreadAssignment(property) && property.expression.getText(source) === 'LOOPBACK_DIRECT')
      || properties.some(property => ts.isPropertyAssignment(property) && property.name.getText(source) === 'proxy'
        && property.initializer.kind === ts.SyntaxKind.FalseKeyword);
    // Nothing in the same object sets another proxy after it.
    const other = properties.some(property => ts.isPropertyAssignment(property) && property.name.getText(source) === 'proxy'
      && property.initializer.kind !== ts.SyntaxKind.FalseKeyword);
    expect({ file, direct, other }).toEqual({ file, direct: true, other: false });
  }
  const native = readFileSync(join(root, 'src/embedding/broker/llama-native.ts'), 'utf8');
  expect(native).toMatch(/const LOOPBACK_DIRECT = \{ proxy: false \} as unknown as \{ proxy\?: string \};/);
});
