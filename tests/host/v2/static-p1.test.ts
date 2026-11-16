import { expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dir, '../../..');
// Independent v1-only control: the same five n21 no-ff merges, with no v2 changes (480d94cc), plus CP-stm-125 v0.5 E's
// reviewed shared-code session-access.ts hunk as one commit (control/cp107-n21-cp125v05; porter ISC 18264).
// CP-stm-132: re-pinned to 64c2ab50 plus exactly CP-132's mcp-bridge.ts hunk (control/cp107-cp132; porter ISC 19252).
// CP-stm-108 purge fix: control 90569656 plus only the session-embeddings.ts purged-legacy guard (control/cp107-cp108-purge).
// CP-stm-128 stage 5: control 037d193d plus only CP-128's mcp-bridge.ts change (control/cp107-cp128; porter ISC 19333).
const BUILD_N = 'e4b64a197eaa7661287c58e8c8a608186c68a243';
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
// ISC16956 explicitly admits these two default-absent native eligibility blocks, not arbitrary option effects.
const nativeExclusions = [
  `if (options?.excludedSessionIds?.length) {
    scopeClause += ' AND +rowid IN (SELECT id FROM session_message_embeddings WHERE session_id NOT IN (SELECT value FROM json_each(?)))';
    ftsParams.push(JSON.stringify(options.excludedSessionIds));
  }`,
  'if (options?.excludedSessionIds?.length) { admitted.sql = `SELECT id FROM session_message_embeddings WHERE id IN (${admitted.sql}) AND session_id NOT IN (SELECT value FROM json_each(?))`; admitted.params.push(JSON.stringify(options.excludedSessionIds)); }',
];
const print = (node:ts.Node, file:ts.SourceFile) => ts.createPrinter({removeComments:true}).printNode(ts.EmitHint.Unspecified,node,file);
const admittedExclusions = new Set(nativeExclusions.map(text=>{const file=ts.createSourceFile('gate.ts',text,ts.ScriptTarget.Latest,true);return print(file.statements[0],file);}));
/** Admit only remote schema gates and the exact native-only narrowing option; all other effects stay visible. */
function withoutAdmission(source: string): string {
  const ast = ts.createSourceFile('session-access.ts', source, ts.ScriptTarget.Latest, true);
  const names = new Set(['admitDatabaseFrom', 'admitRemoteDatabase']);
  const call = (node: ts.Statement) => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && ts.isIdentifier(node.expression.expression) && names.has(node.expression.expression.text);
  const transformed = ts.transform(ast, [context => {
    let nativeScope=false;
    const visit: ts.Visitor = node => {
      if(ts.isFunctionDeclaration(node)) { const old=nativeScope; nativeScope=node.name?.text==='sessionSearchDetailed';
        const next=ts.visitEachChild(node,visit,context); nativeScope=old; return next; }
      if(ts.isInterfaceDeclaration(node) && node.name.text==='SessionSearchScopeOptions') return context.factory.updateInterfaceDeclaration(
        node,node.modifiers,node.name,node.typeParameters,node.heritageClauses,node.members.filter(member=>!(ts.isPropertySignature(member)
          && member.name.getText(ast)==='excludedSessionIds' && member.questionToken && member.type?.getText(ast)==='readonly string[]')));
      if(nativeScope && ts.isIfStatement(node) && admittedExclusions.has(print(node,ast))) return undefined;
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

test('P1-2 n21: thirteen protected paths raw-equal the five-merge v1 control; session access adds only no-op gates; exact samsPlugin bytes', () => {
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
test('BN native eligibility exception is function-bound and exact; confusable effects remain changes',()=>{
  const base='export async function sessionSearchDetailed() {\n  return 107;\n}';
  for(const block of nativeExclusions) {
    expect(withoutAdmission(base.replace('return 107;',block+' return 107;'))).toBe(withoutAdmission(base));
    expect(withoutAdmission(base.replace('return 107;',block.replace('excludedSessionIds','excludedSessionId')+' return 107;'))).not.toBe(withoutAdmission(base));
    expect(withoutAdmission(base.replace('return 107;',block.replace(');',' ); unrelated();')+' return 107;'))).not.toBe(withoutAdmission(base));
    expect(withoutAdmission(('export function other() {'+block+'}'))).not.toBe(withoutAdmission('export function other() {}'));
  }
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
