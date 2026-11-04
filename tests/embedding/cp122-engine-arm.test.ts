import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { parseLlamaWorkerArguments } from '../../src/embedding/broker/worker-llama.js';
import { runEngineArm } from '../fixtures/cp122-engine-arm.js';
import { createDeliveryEnvironment } from '../fixtures/cp122-delivery-driver.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
test('engine arm refuses a live-root environment before importing any candidate native code', async () => {
  const root = createIsolatedTestDir('cp122-engine-guard-'), env = createDeliveryEnvironment(root);
  await expect(runEngineArm({ tree: root, environment: { ...env, XDG_STATE_HOME: 'C:/ai-work/DTD/test-home/state' },
    modelsRoot: root, textsJson: join(root, 'never-read'), spaceLabel: 'unknown', output: join(root, 'out'), selection: {} as any })).rejects.toThrow('ENVIRONMENT');
});
test('harness patience cannot arrive through worker CLI or its explicit production-native constructor', () => {
  const base = ['--profile', 'llamacpp-cuda/q8_0', '--models-root', process.platform === 'win32' ? 'C:/fixture' : '/fixture'];
  expect(parseLlamaWorkerArguments(base)).not.toBeNull();
  expect(parseLlamaWorkerArguments([...base, '--patience-ms', '300000'])).toBeNull();
  const code = readFileSync(fileURLToPath(new URL('../../src/embedding/broker/worker-llama.ts', import.meta.url)), 'utf8');
  const constructorKeys = (code: string) => {
    const tree = ts.createSourceFile('worker-llama.ts', code, ts.ScriptTarget.Latest, true); let constructors = 0; const keys: string[] = [];
    const fields = (input: ts.Node): string[] => {
      if (ts.isParenthesizedExpression(input)) return fields(input.expression);
      if (ts.isConditionalExpression(input)) return [...fields(input.whenTrue), ...fields(input.whenFalse)];
      if (!ts.isObjectLiteralExpression(input)) throw new Error('unbounded constructor spread');
      return input.properties.flatMap(p => ts.isSpreadAssignment(p) ? fields(p.expression) : [p.name!.getText(tree)]);
    };
    const visit = (node: ts.Node) => { if (ts.isCallExpression(node) && node.expression.getText(tree) === 'startLlamaNative') {
      keys.push(...fields(node.arguments[0]!)); constructors++;
    } ts.forEachChild(node, visit); }; visit(tree); expect(constructors).toBe(1); return keys.sort();
  };
  expect(constructorKeys(code)).toEqual(['gpuTimingRoot', 'linux', 'modelsRoot', 'profile', 'receiptPath', 'scratchRoot', 'selection']);
  // The existing conditional Linux object is closed. Spreading all worker options would not be.
  const needle = 'gpuTimingRoot: options.gpuTimingRoot,'; expect(code.split(needle)).toHaveLength(2);
  expect(() => constructorKeys(code.replace(needle, needle + ' ...options,'))).toThrow('unbounded constructor spread');
});
for (const mode of ['good', 'signal', 'sentinel', 'device', 'start-timeout', 'request-timeout', 'unobserved']) test.skipIf(process.platform !== 'win32')(`D3 engine path against fake server: ${mode}`, async () => {
  const root = createIsolatedTestDir('cp122-engine-'), env = createDeliveryEnvironment(root);
  const child = Bun.spawn([process.execPath, '--no-env-file', fileURLToPath(new URL('../fixtures/cp122-engine-actor.ts', import.meta.url)), mode], {
    cwd: join(root, 'project'), env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ err, code }).toEqual({ err: '', code: 0 }); expect(JSON.parse(out)).toMatchObject({ engine: 'PASS', mode, nativeProcesses: 0, ownedProcessesGone: mode !== 'unobserved' });
}, 10_000);
