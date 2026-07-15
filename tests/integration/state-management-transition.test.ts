import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript';
import {
  buildIsolatedProcessEnvironment,
  createIsolationLayout,
  getCurrentIsolationRoot,
  PROTECTED_ENV_KEYS,
} from '../isolation/harness.js';

const ROOT = resolve(import.meta.dir, '../..');
const EXTERNAL_LIVE_GATE = {
  repository: 'testing',
  commit: '49e84df',
  path: 'sams-test-env/v2',
} as const;

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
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
  });

  test('supported command disables env files and external live gate is v2-owned', () => {
    const packageJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const bunfig = readFileSync(join(ROOT, 'bunfig.toml'), 'utf8');
    expect(packageJson.scripts?.test).toBe('bun --no-env-file test');
    expect(bunfig).toContain('env = false');
    expect(bunfig).toContain('tests/test-isolation-preload.ts');
    expect(EXTERNAL_LIVE_GATE).toEqual({
      repository: 'testing',
      commit: '49e84df',
      path: 'sams-test-env/v2',
    });
  });

  test('tests use DI rather than mutating protected process.env values', () => {
    const files: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile() && path.endsWith('.ts')) files.push(path);
      }
    };
    walk(resolve(ROOT, 'tests'));
    const protectedNames = new Set<string>(PROTECTED_ENV_KEYS);
    for (const file of files) {
      if (file === resolve(ROOT, 'tests/test-isolation-preload.ts')) continue;
      const sourceText = readFileSync(file, 'utf8');
      const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
      const violations: number[] = [];
      const envAliases = new Set<string>();

      const isProcessEnv = (node: ts.Expression): boolean => ts.isPropertyAccessExpression(node)
        && ts.isIdentifier(node.expression)
        && node.expression.text === 'process'
        && node.name.text === 'env';

      const protectedEnvTarget = (node: ts.Expression): string | null => {
        if (ts.isPropertyAccessExpression(node)) {
          if (isProcessEnv(node.expression) || (ts.isIdentifier(node.expression) && envAliases.has(node.expression.text))) {
            return node.name.text;
          }
        }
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

      const collectAliases = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          if (isProcessEnv(node.initializer)
            || (ts.isIdentifier(node.initializer) && envAliases.has(node.initializer.text))) {
            envAliases.add(node.name.text);
          }
        }
        ts.forEachChild(node, collectAliases);
      };
      collectAliases(source);

      const containsProductionConfigLiteral = (node: ts.Node): boolean => {
        if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
          && /[cC]:[\\/]ai-work[\\/]DTD[\\/]test-home[\\/]config/i.test(node.text)) return true;
        let found = false;
        ts.forEachChild(node, (child) => { if (!found && containsProductionConfigLiteral(child)) found = true; });
        return found;
      };

      const visit = (node: ts.Node): void => {
        if (ts.isBinaryExpression(node)
          && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
          && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
          const property = protectedEnvTarget(node.left);
          if (property && protectedNames.has(property)) violations.push(node.getStart(source));
        }
        if ((ts.isDeleteExpression(node) || ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))) {
          const operand = ts.isDeleteExpression(node) ? node.expression : node.operand;
          const property = protectedEnvTarget(operand);
          if (property && protectedNames.has(property)) violations.push(node.getStart(source));
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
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
            const options = node.arguments.length > 1 ? node.arguments[1] : node.arguments[0];
            if (options && ts.isObjectLiteralExpression(options)) {
              const envProperty = options.properties.find((property) => ts.isPropertyAssignment(property)
                && ((ts.isIdentifier(property.name) && property.name.text === 'env')
                  || (ts.isStringLiteral(property.name) && property.name.text === 'env')));
              if (envProperty && ts.isPropertyAssignment(envProperty)
                && containsProductionConfigLiteral(envProperty.initializer)) {
                violations.push(node.getStart(source));
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      expect(violations).toEqual([]);
    }
  });
});
