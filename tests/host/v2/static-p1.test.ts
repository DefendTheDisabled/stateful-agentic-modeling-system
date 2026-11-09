import { expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dir, '../../..');
const BUILD_N = '47085defa304d9b8f5637343e95e0b2be3f41728';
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
/** The only admitted protected-file delta is the default-no-op caller/schema gate before remote opens. */
function withoutAdmission(source: string): string {
  const ast = ts.createSourceFile('session-access.ts', source, ts.ScriptTarget.Latest, true);
  const names = new Set(['admitDatabaseFrom', 'admitRemoteDatabase']);
  const call = (node: ts.Statement) => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && ts.isIdentifier(node.expression.expression) && names.has(node.expression.expression.text);
  const transformed = ts.transform(ast, [context => {
    const visit: ts.Visitor = node => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
        && node.moduleSpecifier.text === '../core/remote-admission.js'
        && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
        && node.importClause.namedBindings.elements.every(item => names.has(item.name.text))) return undefined;
      if (ts.isStatement(node) && call(node)) return undefined;
      if (ts.isTryStatement(node) && node.tryBlock.statements.length === 2 && node.tryBlock.statements.every(call)) return undefined;
      return ts.visitEachChild(node, visit, context);
    };
    return file => ts.visitNode(file, visit) as ts.SourceFile;
  }]);
  try { return ts.createPrinter({ removeComments: true }).printFile(transformed.transformed[0]); }
  finally { transformed.dispose(); }
}

test('P1-2 N2: thirteen protected paths raw-equal N+2.1; session access adds only no-op gates; exact samsPlugin bytes', () => {
  const files = git(['diff', '--exit-code', BUILD_N, '--', ...protectedFiles.filter(file => file !== 'src/session/session-access.ts')]);
  expect(files.exitCode).toBe(0); expect(files.stdout).toBe('');
  const access = git(['show', `${BUILD_N}:src/session/session-access.ts`]);
  expect(access.exitCode).toBe(0);
  expect(withoutAdmission(readFileSync(join(root, 'src/session/session-access.ts'), 'utf8'))).toBe(withoutAdmission(access.stdout));
  const baseline = git(['show', `${BUILD_N}:src/plugin/index.ts`]);
  expect(baseline.exitCode).toBe(0);
  const before = samsPluginSpan(baseline.stdout);
  const current = samsPluginSpan(readFileSync(join(root, 'src/plugin/index.ts'), 'utf8'));
  expect(current).toBe(before);
  expect(samsPluginSpan(baseline.stdout.replace('export async function samsPlugin(input:', 'export async function samsPlugin(changed:'))).not.toBe(before);
});

test('BN protected-session comparator removes only actual admission calls, not confusable or unrelated effects', () => {
  const source = 'export function value() { return 107; }';
  expect(withoutAdmission('admitDatabaseFrom(source, path);\n' + source)).toBe(withoutAdmission(source));
  expect(withoutAdmission('admitDatabaseFr0m(source, path);\n' + source)).not.toBe(withoutAdmission(source));
  expect(withoutAdmission(source.replace('107', '108'))).not.toBe(withoutAdmission(source));
  expect(withoutAdmission('try { admitDatabaseFrom(source,path); unrelated(); } catch {}\n' + source)).not.toBe(withoutAdmission(source));
});

test('packet b preservation: embedding-health bytes and v1 createToastAdapter span stay exact', () => {
  const health = git(['show', `${BUILD_N}:src/core/embedding-health.ts`]);
  expect(health.exitCode).toBe(0);
  expect(readFileSync(join(root, 'src/core/embedding-health.ts'))).toEqual(Buffer.from(health.stdout));
  const before = git(['show', `${BUILD_N}:src/plugin/index.ts`]);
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

test('P7 sixth seam adds only the normalized sink export; BN bytes remain exact [confusable mutation controls]', () => {
  const before = git(['show', `${BUILD_N}:src/session/session-embeddings.ts`]);
  expect(before.exitCode).toBe(0);
  const current = readFileSync(join(root, 'src/session/session-embeddings.ts'), 'utf8');
  const declaration = 'function indexNormalizedSessionMessage(options: {';
  const admitted = `export ${declaration}`;
  const withoutOnlyThisExport = (source: string) => source.replace(admitted, declaration);
  expect(current.split(admitted)).toHaveLength(2);
  expect(withoutOnlyThisExport(current)).toBe(before.stdout);
  expect(withoutOnlyThisExport(current.replace('mode === \'insert-ignore\'', 'mode !== \'insert-ignore\''))).not.toBe(before.stdout);
  expect(withoutOnlyThisExport(current.replace(admitted, 'export function indexNormalizedSessionMessag3(options: {'))).not.toBe(before.stdout);
  expect(withoutOnlyThisExport(current + '\nexport const unrelatedEffect = true;\n')).not.toBe(before.stdout);
});
