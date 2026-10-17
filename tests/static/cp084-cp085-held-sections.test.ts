/**
 * Integration-3 C-4: CP-084 long-by-design sections equal CP-085's convention-held selectors.
 * Author: Assistant-Sonnet 2026-10-15T15:49-05:00; integrated by Partner-GPT 2026-10-15T16:02-05:00.
 * Read the real selector AST, not comments/strings; no production list merge or new export.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { LONG_BY_DESIGN_SECTIONS } from '../../src/constants.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SNAPSHOT_SOURCE = join(PACKAGE_ROOT, 'src', 'injection', 'snapshot.ts');
const COMPOSE = 'composeSessionStart';
interface SelectorLiteral { section: string; start: number; end: number }
function findFunctionBody(node: ts.Node, name: string): ts.Block | undefined {
  if (ts.isFunctionDeclaration(node) && node.name?.text === name) return node.body;
  return ts.forEachChild(node, child => findFunctionBody(child, name));
}
const isSectionAccess = (node: ts.Expression): boolean => ts.isPropertyAccessExpression(node) && node.name.text === 'section';
function selectorLiterals(code: string): SelectorLiteral[] {
  const file = ts.createSourceFile('held.ts', code, ts.ScriptTarget.Latest, true), body = findFunctionBody(file, COMPOSE);
  if (!body) throw new Error(`${COMPOSE} not found: update this reader to the selector's new shape`);
  const found: SelectorLiteral[] = [];
  const take = (literal: ts.Expression): void => {
    if (ts.isStringLiteralLike(literal)) found.push({ section: literal.text, start: literal.getStart(file), end: literal.getEnd() });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'singleton' && node.arguments.length > 0) take(node.arguments[0]);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
      if (isSectionAccess(node.left)) take(node.right);
      if (isSectionAccess(node.right)) take(node.left);
    }
    ts.forEachChild(node, visit);
  };
  visit(body); return found;
}
function heldSectionsOf(code: string): string[] { return [...new Set(selectorLiterals(code).map(literal => literal.section))].sort(); }
function differences(held: readonly string[], counted: readonly string[]): { onlyHeld: string[]; onlyCounted: string[] } {
  return { onlyHeld: held.filter(section => !counted.includes(section)), onlyCounted: counted.filter(section => !held.includes(section)) };
}

describe('CP-084 long-by-design sections and CP-085 convention-held sections stay equal', () => {
  test('the sections CP-084 counts as long by design equal CP-085 convention-held selectors', () => {
    const counted: string[] = [...LONG_BY_DESIGN_SECTIONS], held = heldSectionsOf(readFileSync(SNAPSHOT_SOURCE, 'utf8'));
    expect(held.length, `no held-section selector found in ${COMPOSE}`).toBeGreaterThan(0);
    expect(differences(held, counted)).toEqual({ onlyHeld: [], onlyCounted: [] });
  });
  test('CALIBRATION - selectors are read from composeSessionStart, not comments strings or other functions', () => {
    const code = `export async function composeSessionStart(db: unknown) {
      const singleton = (section: string) => rows.filter(row => row.type === 'a' && row.section === section)[0];
      const first = singleton('alpha'); const second = singleton('beta');
      const limits = rows.filter(row => row.type === 'b' && row.section === 'gamma');
      const reversed = rows.filter(row => 'delta' === row.section);
      // singleton('ghost-comment'); row.section === 'ghost-comment'
      const note = "singleton('ghost-string') row.section === 'ghost-string'";
      const other = rows.filter(row => row.kind === 'ghost-property' && row.section === first);
    }
    function elsewhere() { return singleton('ghost-outside') && rows.filter(row => row.section === 'ghost-outside'); }`;
    expect(heldSectionsOf(code)).toEqual(['alpha', 'beta', 'delta', 'gamma']);
    expect(() => heldSectionsOf('export const unrelated = 1;')).toThrow(COMPOSE);
  });
  test('CALIBRATION - a change on either side is reported with the section that moved', () => {
    const real = readFileSync(SNAPSHOT_SOURCE, 'utf8'), healthy = heldSectionsOf(real);
    expect(healthy.length, 'the reader found no selector to mutate').toBeGreaterThan(0);
    expect(differences(heldSectionsOf(real), healthy)).toEqual({ onlyHeld: [], onlyCounted: [] });
    const moved = healthy[0], renamed = `${moved}-renamed`; let mutated = real;
    const sites = selectorLiterals(real).filter(literal => literal.section === moved);
    for (const site of sites.sort((a, b) => b.start - a.start)) mutated = mutated.slice(0, site.start) + JSON.stringify(renamed) + mutated.slice(site.end);
    expect(mutated, 'the mutation did not apply').not.toBe(real);
    expect(differences(heldSectionsOf(mutated), healthy)).toEqual({ onlyHeld: [renamed], onlyCounted: [moved] });
    expect(differences(healthy, [...healthy, 'added'])).toEqual({ onlyHeld: [], onlyCounted: ['added'] });
    expect(differences(healthy, healthy.slice(1))).toEqual({ onlyHeld: [moved], onlyCounted: [] });
  });
});
