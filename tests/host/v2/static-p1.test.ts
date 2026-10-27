import { expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dir, '../../..');
export const protectedFiles = ['src/plugin-entry.ts', 'src/opencode-plugin.d.ts', 'src/plugin/config-hook.ts',
  'src/plugin/configured-roster.ts', 'src/plugin/liveness.ts', 'src/plugin/installer.ts', 'src/plugin/signal-registry.ts',
  'src/session/stored-history.ts', 'src/session/notice-marker.ts', 'src/session/session-access.ts',
  'src/session/session-index-run.ts', 'src/injection/held-state.ts', 'src/templates/plugin/acf-compaction.ts', 'src/plugin/mcp-bridge.ts'];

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

function git(args: string[]) {
  // Scratch controls have copied source, not a second Git history. Only metadata comes
  // from the owner-provided build repo; the function bytes below always come from this copy.
  const marker = join(root, 'CP107_CONTROL.json');
  const metadata = existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : null;
  if (metadata && metadata.owner !== 'ses_e8cae1e60ffenekLau7Hpfgm7y') throw new Error('Unknown control copy');
  const result = Bun.spawnSync(['git', ...args], { cwd: metadata?.source ?? root });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}
function samsPluginSpan(source: string) {
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const fn = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'samsPlugin');
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body) throw new Error('samsPlugin function/hook-object span absent');
  return source.slice(fn.getStart(ast), fn.getEnd()); // no newline normalization
}
test('P1-2: unchanged-by-rule Git diff and exact samsPlugin function/hook bytes [control: protected-span-edit]', () => {
  const files = git(['diff', '--exit-code', 'a9867a6', '--', ...protectedFiles]);
  expect(files.exitCode).toBe(0); expect(files.stdout).toBe('');
  const baseline = git(['show', 'a9867a6:src/plugin/index.ts']);
  expect(baseline.exitCode).toBe(0);
  const before = samsPluginSpan(baseline.stdout);
  const current = samsPluginSpan(readFileSync(join(root, 'src/plugin/index.ts'), 'utf8'));
  expect(current).toBe(before);
  expect(samsPluginSpan(baseline.stdout.replace('export async function samsPlugin(input:', 'export async function samsPlugin(changed:'))).not.toBe(before);
});

test('packet b preservation: embedding-health bytes and v1 createToastAdapter span stay exact', () => {
  const health = git(['show', 'a9867a6:src/core/embedding-health.ts']);
  expect(health.exitCode).toBe(0);
  expect(readFileSync(join(root, 'src/core/embedding-health.ts'))).toEqual(Buffer.from(health.stdout));
  const before = git(['show', 'a9867a6:src/plugin/index.ts']);
  const span = (text: string) => {
    const ast = ts.createSourceFile('index.ts', text, ts.ScriptTarget.Latest, true);
    const fn = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'createToastAdapter');
    if (!fn) throw new Error('v1 toast adapter absent');
    return text.slice(fn.getStart(ast), fn.getEnd());
  };
  expect(before.exitCode).toBe(0);
  const expected = span(before.stdout);
  expect(span(readFileSync(join(root, 'src/plugin/index.ts'), 'utf8'))).toBe(expected);
  expect(span(before.stdout + '\n// outside the adapter\n')).toBe(expected);
  expect(span(before.stdout.replace('function createToastAdapter(client:', 'function createToastAdapter(changed:'))).not.toBe(expected);
});
