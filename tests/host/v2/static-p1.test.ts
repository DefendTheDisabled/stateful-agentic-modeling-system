import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dir, '../../..');

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? sources(join(directory, entry.name)) : entry.name.endsWith('.ts') ? [join(directory, entry.name)] : []);
}
function forbidden(source: string): string[] {
  const failures: string[] = [];
  const ast = ts.createSourceFile('unit.ts', source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.expression.getText(ast) === 'process') {
      const method = node.expression.name.text;
      if (['exit', 'abort', 'kill'].includes(method)) failures.push(method);
      const event = node.arguments[0];
      if (['on', 'once', 'prependListener'].includes(method) && event && ts.isStringLiteralLike(event)
        && /^(SIG[A-Z0-9]+|exit|beforeExit|uncaughtException|unhandledRejection)$/.test(event.text)) failures.push(`${method}:${event.text}`);
    }
    if (ts.isStringLiteralLike(node) && /(?:^|\/)signal-registry(?:\.[jt]s)?$/.test(node.text)) failures.push('signal-registry');
    ts.forEachChild(node, visit);
  };
  visit(ast); return failures;
}

test('P1-T7 static: no host process authority or signal-registry import [controls: injected-v1/uncaught/rejection]', () => {
  for (const file of sources(join(root, 'src/host/v2'))) expect({ file, violations: forbidden(readFileSync(file, 'utf8')) })
    .toEqual({ file, violations: [] });
});
test('P1-T7 scanner discriminates positive injections from confusable harmless text', () => {
  for (const source of ["process.on('SIGTERM', () => {});", "process.once('uncaughtException', () => {});",
    "process.prependListener('unhandledRejection', () => {});", 'process.exit(0);', 'process.abort();', 'process.kill(process.pid);',
    "import '../../plugin/signal-registry.js';"]) expect(forbidden(source).length).toBeGreaterThan(0);
  for (const source of ["// process.exit(0)", "const text = `process.on('SIGINT')`;", "other.on('SIGINT', () => {});",
    "process.on('message', () => {});"]) expect(forbidden(source)).toEqual([]);
});
