/** CP-ocp-112 step 10a: work-folder copies need no real-database confirmation; paths outside both roots still do. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { assertWritable } from '../../src/cli/served-model-port.js';
import type { PortPlan } from '../../src/migration/served-model-port.js';

const plan = { digest: 'cp107-plan-digest' } as PortPlan;
const temp = join(tmpdir(), 'opencode-copy-root');
const work = join(tmpdir(), 'work-copy-root');
let previousWorkDir: string | undefined;
beforeEach(() => { previousWorkDir = process.env.OPENCODE_WORK_DIR; });
afterEach(() => {
  if (previousWorkDir === undefined) delete process.env.OPENCODE_WORK_DIR;
  else process.env.OPENCODE_WORK_DIR = previousWorkDir;
});

test('a database under OPENCODE_WORK_DIR or the Temp copy root needs no real-database confirmation', () => {
  process.env.OPENCODE_WORK_DIR = work;
  expect(() => assertWritable(join(work, 'run', 'copy.db'), plan, '', temp)).not.toThrow();
  expect(() => assertWritable(join(temp, 'run', 'copy.db'), plan, '', temp)).not.toThrow();
  if (process.platform === 'win32') {
    expect(() => assertWritable(join(temp.toUpperCase(), 'run', 'copy.db'), plan, '', temp)).not.toThrow();
    expect(() => assertWritable(join(work.toUpperCase(), 'run', 'copy.db'), plan, '', temp)).not.toThrow();
  }
});

test('outside both copy roots is refused unless the exact plan digest confirms a real write', () => {
  process.env.OPENCODE_WORK_DIR = work;
  const outside = join(tmpdir(), 'real-project', '.state', 'sams.db');
  expect(() => assertWritable(outside, plan, '', temp)).toThrow(/real database/);
  expect(() => assertWritable(outside, plan, 'not-the-digest', temp)).toThrow(/real database/);
  expect(() => assertWritable(outside, plan, plan.digest!, temp)).not.toThrow();
});

test('unset work dir keeps the Temp-only behavior', () => {
  delete process.env.OPENCODE_WORK_DIR;
  expect(() => assertWritable(join(temp, 'copy.db'), plan, '', temp)).not.toThrow();
  expect(() => assertWritable(join(work, 'copy.db'), plan, '', temp)).toThrow(/real database/);
});

test('a shared prefix and a parent escape do not make a database a copy', () => {
  process.env.OPENCODE_WORK_DIR = `${work}/`;
  expect(() => assertWritable(join(work, 'run', 'copy.db'), plan, '', temp)).not.toThrow();
  for (const outside of [join(`${work}2`, 'copy.db'), `${work}${sep}..${sep}real-project${sep}sams.db`, join(`${temp}2`, 'copy.db')]) {
    expect(() => assertWritable(outside, plan, '', temp)).toThrow(/real database/);
  }
});
