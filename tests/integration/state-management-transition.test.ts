import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript';
import { SAMS_WRITE_TOOLS } from '../../src/constants.js';
import { shutdownPlugin } from '../../src/plugin/index.js';
import { invokeTestSamsPlugin } from '../fixtures/plugin-test-helpers.js';
import {
  buildIsolatedProcessEnvironment,
  createIsolationLayout,
  getCurrentIsolationRoot,
  isProtectedEnvironmentKey,
  PROTECTED_ENV_KEYS,
} from '../isolation/harness.js';

const ROOT = resolve(import.meta.dir, '../..');
const TRACEABILITY = JSON.parse(
  readFileSync(join(ROOT, 'tests/fixtures/cp061-traceability.json'), 'utf8'),
) as {
  authoritative: { partition1StartHeads: { testing: string } };
  immutableStage2B: {
    owner: string;
    head: string;
    root: string;
    compositeSha256: string;
  };
};
const ACCEPTED_STAGE2B = {
  repository: TRACEABILITY.immutableStage2B.owner,
  commit: TRACEABILITY.immutableStage2B.head,
  path: TRACEABILITY.immutableStage2B.root.split(':', 2)[1]!.split('/artifacts/', 1)[0]!,
  artifact: TRACEABILITY.immutableStage2B.root.split(':', 2)[1]!,
  compositeSha256: TRACEABILITY.immutableStage2B.compositeSha256,
} as const;

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function environmentGuardViolations(file: string, sourceText: string): number[] {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
  const violations: number[] = [];
  const envAliases = new Set<string>();
  const indirectEnvObjects = new Set<string>();
  const childProcessNamespaces = new Set<string>();
  const childProcessCalls = new Set<string>();
  const spawnNames = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']);

  const isProcessEnv = (node: ts.Expression): boolean => ts.isPropertyAccessExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === 'process'
    && node.name.text === 'env';

  const referencesEnv = (node: ts.Node): boolean => {
    if (ts.isExpression(node)
      && (isProcessEnv(node) || (ts.isIdentifier(node) && envAliases.has(node.text)))) return true;
    let found = false;
    ts.forEachChild(node, (child) => { if (!found && referencesEnv(child)) found = true; });
    return found;
  };

  const containsProductionConfigLiteral = (node: ts.Node): boolean => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      && /[cC]:[\\/]ai-work[\\/]DTD[\\/]test-home[\\/]config/i.test(node.text)) return true;
    let found = false;
    ts.forEachChild(node, (child) => { if (!found && containsProductionConfigLiteral(child)) found = true; });
    return found;
  };

  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)
      && ts.isStringLiteral(node.moduleSpecifier)
      && /^(?:node:)?child_process$/u.test(node.moduleSpecifier.text)
      && node.importClause) {
      const bindings = node.importClause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) childProcessNamespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const imported = element.propertyName?.text ?? element.name.text;
          if (spawnNames.has(imported)) childProcessCalls.add(element.name.text);
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        if (isProcessEnv(node.initializer)
          || (ts.isIdentifier(node.initializer) && envAliases.has(node.initializer.text))) {
          envAliases.add(node.name.text);
        }
        if (referencesEnv(node.initializer) || containsProductionConfigLiteral(node.initializer)) {
          indirectEnvObjects.add(node.name.text);
        }
      } else if (ts.isObjectBindingPattern(node.name)
        && ts.isIdentifier(node.initializer)
        && node.initializer.text === 'process') {
        for (const element of node.name.elements) {
          const sourceName = element.propertyName && ts.isIdentifier(element.propertyName)
            ? element.propertyName.text
            : ts.isIdentifier(element.name) ? element.name.text : '';
          if (sourceName === 'env' && ts.isIdentifier(element.name)) envAliases.add(element.name.text);
        }
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  const protectedEnvTarget = (node: ts.Expression): string | null => {
    if (ts.isPropertyAccessExpression(node)
      && (isProcessEnv(node.expression)
        || (ts.isIdentifier(node.expression) && envAliases.has(node.expression.text)))) return node.name.text;
    if (ts.isElementAccessExpression(node)) {
      const owner = node.expression;
      const argument = node.argumentExpression;
      if ((isProcessEnv(owner) || (ts.isIdentifier(owner) && envAliases.has(owner.text)))
        && argument && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))) {
        return argument.text;
      }
    }
    return null;
  };

  const envPropertyRisk = (node: ts.Expression): boolean => containsProductionConfigLiteral(node)
    || isProcessEnv(node)
    || (ts.isIdentifier(node) && (envAliases.has(node.text) || indirectEnvObjects.has(node.text)));

  const isChildProcessCall = (node: ts.LeftHandSideExpression): boolean => {
    if (ts.isIdentifier(node)) return childProcessCalls.has(node.text);
    return ts.isPropertyAccessExpression(node)
      && ts.isIdentifier(node.expression)
      && childProcessNamespaces.has(node.expression.text)
      && spawnNames.has(node.name.text);
  };

  const inspectSpawnOptions = (call: ts.CallExpression): void => {
    for (const argument of call.arguments) {
      if (!ts.isObjectLiteralExpression(argument)) continue;
      const envProperty = argument.properties.find(property => ts.isPropertyAssignment(property)
        && ((ts.isIdentifier(property.name) && property.name.text === 'env')
          || (ts.isStringLiteral(property.name) && property.name.text === 'env')));
      if (envProperty && ts.isPropertyAssignment(envProperty)
        && envPropertyRisk(envProperty.initializer)) violations.push(call.getStart(source));
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node)
      && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      if (isProcessEnv(node.left)) violations.push(node.getStart(source));
      const property = protectedEnvTarget(node.left);
      if (property && isProtectedEnvironmentKey(property)) violations.push(node.getStart(source));
    }
    if (ts.isDeleteExpression(node) || ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
      const operand = ts.isDeleteExpression(node) ? node.expression : node.operand;
      const property = protectedEnvTarget(operand);
      if (property && isProtectedEnvironmentKey(property)) violations.push(node.getStart(source));
    }
    if (ts.isCallExpression(node)) {
      if (ts.isPropertyAccessExpression(node.expression)) {
        const owner = node.expression.expression;
        const method = node.expression.name.text;
        const directEnv = node.arguments[0]
          && (isProcessEnv(node.arguments[0] as ts.Expression)
            || (ts.isIdentifier(node.arguments[0]) && envAliases.has(node.arguments[0].text)));
        if (directEnv && ((ts.isIdentifier(owner) && owner.text === 'Object'
          && (method === 'assign' || method === 'defineProperty'))
          || (ts.isIdentifier(owner) && owner.text === 'Reflect' && method === 'set'))) {
          violations.push(node.getStart(source));
        }
        if (ts.isIdentifier(owner) && owner.text === 'Bun' && (method === 'spawn' || method === 'spawnSync')) {
          inspectSpawnOptions(node);
        }
      }
      if (isChildProcessCall(node.expression)) inspectSpawnOptions(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...new Set(violations)];
}

describe('CP-061 T-30 nested test-environment boundary', () => {
  test('preload places every mutable path in one disposable root', () => {
    const root = getCurrentIsolationRoot();
    for (const key of PROTECTED_ENV_KEYS) {
      const value = process.env[key];
      if (!value || key === 'SAMS_DTD_ROOT' || key === 'SAMS_TEST_SYSTEM_TEMP_ROOT') continue;
      expect(isWithin(root, resolve(value))).toBe(true);
    }
    expect(process.env.XDG_CONFIG_HOME).not.toContain('test-home');
    expect(process.env.OPENCODE_CONFIG_DIR).not.toContain('test-home');
  });

  test('explicit child environments remain isolated and reject protected overrides', () => {
    const root = getCurrentIsolationRoot();
    const a = createIsolationLayout(join(root, 'child-a'));
    const b = createIsolationLayout(join(root, 'child-b'));
    const envA = buildIsolatedProcessEnvironment(a);
    const envB = buildIsolatedProcessEnvironment(b);
    expect(envA.XDG_CONFIG_HOME).not.toBe(envB.XDG_CONFIG_HOME);
    expect(envA.OPENCODE_DB).not.toBe(envB.OPENCODE_DB);
    expect(() => buildIsolatedProcessEnvironment(a, process.env, {
      XDG_CONFIG_HOME: 'C:/forbidden',
    })).toThrow(/Protected test environment override/);
    expect(() => buildIsolatedProcessEnvironment(a, process.env, {
      SAMS_TEST_SUPERVISOR_DESCRIPTOR: '{}',
    })).toThrow(/Protected test environment override/);
  });

  test('Windows environment aliases cannot override protected values in a real child', async () => {
    expect(isProtectedEnvironmentKey('TEMP', 'linux')).toBe(true);
    expect(isProtectedEnvironmentKey('temp', 'linux')).toBe(false);
    expect(isProtectedEnvironmentKey('temp', 'win32')).toBe(true);
    expect(isProtectedEnvironmentKey('Temp', 'win32')).toBe(true);
    expect(isProtectedEnvironmentKey('sams_test_supervisor_descriptor', 'win32')).toBe(true);
    expect(isProtectedEnvironmentKey('SaMs_TeSt_SuPeRvIsOr_DeScRiPtOr', 'win32')).toBe(true);
    if (process.platform !== 'win32') return;

    const root = getCurrentIsolationRoot();
    const layout = createIsolationLayout(join(root, 'case-alias-child'));
    const outside = join(root, 'case-alias-outside');
    const aliases = [
      'temp',
      'Temp',
      'sams_test_supervisor_descriptor',
      'SaMs_TeSt_SuPeRvIsOr_DeScRiPtOr',
    ];
    for (const alias of aliases) {
      expect(() => buildIsolatedProcessEnvironment(layout, undefined, {
        [alias]: outside,
      })).toThrow(/Protected test environment override/);
    }

    const poisonedBase: NodeJS.ProcessEnv = {
      ...process.env,
      temp: outside,
      Temp: outside,
      sams_test_supervisor_descriptor: '{"unsafe":true}',
      SaMs_TeSt_SuPeRvIsOr_DeScRiPtOr: '{"unsafe":true}',
    };
    const childEnvironment = buildIsolatedProcessEnvironment(layout, poisonedBase);
    const script = [
      'const entries = Object.entries(process.env);',
      'const temp = entries.filter(([key]) => key.toLowerCase() === "temp");',
      'const descriptors = entries.filter(([key]) => key.toLowerCase() === "sams_test_supervisor_descriptor");',
      'console.log(JSON.stringify({ temp, descriptors }));',
    ].join(' ');
    const child = Bun.spawn([process.execPath, '--no-env-file', '--eval', script], {
      env: childEnvironment,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    await child[Symbol.asyncDispose]();
    expect(exitCode, stderr).toBe(0);
    const observed = JSON.parse(stdout) as { temp: Array<[string, string]>; descriptors: Array<[string, string]> };
    expect(observed.temp).toHaveLength(1);
    expect(observed.temp[0]![1]).toBe(layout.temp);
    expect(observed.descriptors).toEqual([]);
  });

  test('supported command disables env files and Stage 2B fixture anchors are schema-consistent', () => {
    const packageJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const bunfig = readFileSync(join(ROOT, 'bunfig.toml'), 'utf8');
    expect(packageJson.scripts?.test).toBe('bun --no-env-file tests/isolation/supervisor.ts');
    expect(bunfig).toContain('env = false');
    expect(bunfig).toContain('tests/test-isolation-preload.ts');
    expect(ACCEPTED_STAGE2B.repository).toBe('testing');
    expect(ACCEPTED_STAGE2B.commit).toMatch(/^[0-9a-f]{40}$/u);
    expect(ACCEPTED_STAGE2B.commit).toBe(TRACEABILITY.authoritative.partition1StartHeads.testing);
    expect(ACCEPTED_STAGE2B.path).toBe('sams-test-env/v2');
    expect(ACCEPTED_STAGE2B.artifact).toMatch(/^sams-test-env\/v2\/artifacts\/[a-z0-9-]+$/iu);
    expect(ACCEPTED_STAGE2B.compositeSha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  test('modern samsPlugin always registers CP-039 config authority', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sams-cp061-config-registration-'));
    try {
      const hooks = await invokeTestSamsPlugin({
        client: null as unknown,
        project: null as unknown,
        directory: tempDir,
        worktree: tempDir,
        serverUrl: new URL('http://localhost:3000'),
        $: null as unknown,
      });
      const configHook = hooks.config as ((config: any) => Promise<void>) | undefined;
      expect(configHook).toBeFunction();

      const cfg: any = {
        hook_enabled: false,
        agent: { 'state-manager': {}, 'principal-opus': {} },
      };
      await configHook!(cfg);

      for (const tool of SAMS_WRITE_TOOLS) {
        expect(cfg.permission[tool]).toBe('deny');
        expect(cfg.agent['state-manager'].permission[tool]).toBe('allow');
      }
    } finally {
      shutdownPlugin();
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Windows can retain a transient SQLite handle after shutdown. The
        // process-scoped isolation root is removed by the harness teardown.
      }
    }
  });

  test('environment guard detects wholesale, destructured, child-process, and indirect mutations', () => {
    const fixtures = [
      'process.env = {};',
      'const { env } = process; env.XDG_CONFIG_HOME = "C:/forbidden";',
      'import { spawn } from "node:child_process"; spawn("bun", [], { env: process.env });',
      'import * as cp from "child_process"; const childEnv = { ...process.env, XDG_CONFIG_HOME: "C:/ai-work/DTD/test-home/config" }; cp.spawn("bun", [], { env: childEnv });',
      'const childEnv = { ...process.env, OPENCODE_CONFIG_DIR: "C:/ai-work/DTD/test-home/config/opencode" }; Bun.spawn({ cmd: ["bun"], env: childEnv });',
    ];
    for (const [index, source] of fixtures.entries()) {
      expect(environmentGuardViolations(`guard-fixture-${index}.ts`, source).length).toBeGreaterThan(0);
    }
    const caseAliases = [
      'process.env.temp = "C:/forbidden";',
      'process.env.Temp = "C:/forbidden";',
      'process.env.sams_test_supervisor_descriptor = "{}";',
      'const { env } = process; delete env.SaMs_TeSt_SuPeRvIsOr_DeScRiPtOr;',
    ];
    for (const [index, source] of caseAliases.entries()) {
      const violations = environmentGuardViolations(`case-alias-${index}.ts`, source);
      if (process.platform === 'win32') expect(violations.length).toBeGreaterThan(0);
      else expect(violations).toEqual([]);
    }
    expect(environmentGuardViolations('safe-fixture.ts', [
      'import { spawn } from "node:child_process";',
      'const isolated = { XDG_CONFIG_HOME: "C:/tmp/isolated-config" };',
      'spawn("bun", [], { env: isolated });',
    ].join('\n'))).toEqual([]);
  });

  test('the whole-tree guard reports every violating file, not only the first', () => {
    const report = guardViolationReport([
      ['tests/a-first.ts', 'process.env.XDG_CONFIG_HOME = "C:/forbidden";'],
      ['tests/b-safe.ts', 'const isolated = { XDG_CONFIG_HOME: "C:/tmp/isolated-config" };'],
      ['tests/c-second.ts', 'const keep = 1;\nprocess.env = {};\nconst { env } = process; env.XDG_CONFIG_HOME = "C:/forbidden";'],
    ]);
    expect(Object.keys(report)).toEqual(['tests/a-first.ts', 'tests/c-second.ts']);
    expect(report['tests/a-first.ts']).toEqual([1]);
    expect(report['tests/c-second.ts']).toEqual([2, 3]);
  });

  test('tests use DI rather than mutating protected process.env values or leaking production config to children', () => {
    const files: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile() && path.endsWith('.ts')) files.push(path);
      }
    };
    walk(resolve(ROOT, 'tests'));
    const preload = resolve(ROOT, 'tests/test-isolation-preload.ts');
    // Report every violating file with its line numbers in one assertion, so one
    // already-red cause cannot hide later ones.
    expect(guardViolationReport(files.filter(file => file !== preload)
      .map(file => [relative(ROOT, file).split(sep).join('/'), readFileSync(file, 'utf8')] as const))).toEqual({});
  });
});

/** Violations keyed by file, as sorted unique 1-based line numbers; clean files are omitted. */
function guardViolationReport(entries: ReadonlyArray<readonly [string, string]>): Record<string, number[]> {
  const report: Record<string, number[]> = {};
  for (const [file, sourceText] of entries) {
    const offsets = environmentGuardViolations(file, sourceText);
    if (offsets.length === 0) continue;
    report[file] = [...new Set(offsets.map(offset => sourceText.slice(0, offset).split('\n').length))].sort((a, b) => a - b);
  }
  return report;
}
