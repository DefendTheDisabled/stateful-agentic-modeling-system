import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

function calls(source: string): { concrete: number; qualify: number } {
  const file = ts.createSourceFile('broker.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let concrete = 0, qualify = 0;
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
        && callee.expression.text === 'Bun' && callee.name.text === 'spawn') concrete++;
      if ((ts.isIdentifier(callee) && callee.text === 'qualifyBrokerInterpreter')
        || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'qualifyBrokerInterpreter')) qualify++;
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return { concrete, qualify };
}

describe('CP-stm-093 A2 — concrete probe ownership and zero worker-probe starts', () => {
  test('the instrument distinguishes a call from a confusable source mention', () => {
    expect(calls('const x = "Bun.spawn("; // qualifyBrokerInterpreter()')).toEqual({ concrete: 0, qualify: 0 });
    expect(calls('function run() { Bun.spawn([]); qualifyBrokerInterpreter({}); }')).toEqual({ concrete: 1, qualify: 1 });
  });
  test('only the client supplies the concrete metadata spawner; the worker has only its target spawn', () => {
    const directory = resolve(import.meta.dir, '../../src/embedding/broker');
    const expected = {
      'launch.ts': { concrete: 0, qualify: 0 },
      'client.ts': { concrete: 1, qualify: 1 },
      'election.ts': { concrete: 0, qualify: 0 },
      'supervisor-main.ts': { concrete: 0, qualify: 0 },
      'supervisor.ts': { concrete: 0, qualify: 0 },
      'worker-host.ts': { concrete: 1, qualify: 0 },
    };
    for (const [name, footprint] of Object.entries(expected)) {
      expect(calls(readFileSync(resolve(directory, name), 'utf8')), name).toEqual(footprint);
    }
  });
});
