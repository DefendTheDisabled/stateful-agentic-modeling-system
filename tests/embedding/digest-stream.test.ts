/** Author: Partner-GPT 2026-11-10T10:29-06:00 — byte identity and an actual one-chunk production mutant. */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { closureDigest } from '../../src/embedding/broker/execution-profile.js';
const root = mkdtempSync(join(tmpdir(), 'cp108-digest-stream-'));
writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ purpose: 'synthetic closure hash fixtures only', pid: process.pid, created: new Date().toISOString() }));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const legacy = (paths: readonly string[]) => {
  const lines = [...paths].map(p => p.split(sep).join(posix.sep)).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map(rel => `${rel}:${createHash('sha256').update(readFileSync(join(root, rel.split(posix.sep).join(sep)))).digest('hex')}`);
  return `sha256:${createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex')}`;
};
const largeFixture = () => {
  if (existsSync(join(root, 'large'))) return;
  const fd = openSync(join(root, 'large'), 'wx'), block = Buffer.alloc(1024 * 1024, 0x35);
  try { for (let i = 0; i < 128; i++) expect(writeSync(fd, block)).toBe(block.length); expect(writeSync(fd, Buffer.from('seventeen-byte-end'))).toBe(18); }
  finally { closeSync(fd); }
};
describe('CP-stm-108 bounded closure streaming', () => {
  test('preserves empty, binary, nested, UTF-8 ordering and a short file after a longer file', () => {
    mkdirSync(join(root, 'nested')); writeFileSync(join(root, 'empty'), ''); writeFileSync(join(root, 'nested', 'binary'), Buffer.from([0, 255, 1, 0, 7]));
    writeFileSync(join(root, '\uE000'), 'private-use'); writeFileSync(join(root, '\u{10000}'), 'supplementary'); writeFileSync(join(root, 'short'), 'x');
    const paths = ['\u{10000}', join('nested', 'binary'), '\uE000', 'empty', 'short'];
    expect(closureDigest(root, paths)).toBe(legacy(paths)); expect(closureDigest(root, [])).toBe(legacy([]));
  });
  test('matches the original whole-file result on 128 MiB plus a non-buffer-sized tail', () => {
    largeFixture(); writeFileSync(join(root, 'short'), 'x');
    expect(statSync(join(root, 'large')).size).toBe(128 * 1024 * 1024 + 18);
    expect(closureDigest(root, ['large', 'short'])).toBe(legacy(['large', 'short']));
  });
  test('the same fixture kills an actual production-loop mutant that reads only the first chunk', async () => {
    largeFixture();
    const directory = resolve(import.meta.dir, '../../src/embedding/broker');
    const source = readFileSync(join(directory, 'execution-profile.ts'), 'utf8');
    const needle = 'while ((length = readSync(fd, buffer, 0, buffer.length, null)) > 0)';
    expect(source.split(needle).length - 1).toBe(1);
    // Keep the module's real dependencies; only its hash loop is mutated.
    const linked = source.replace(/from '(\.\/[^']+)\.js'/g, (_, dependency) => `from '${pathToFileURL(resolve(directory, `${dependency}.ts`)).href}'`);
    const file = join(root, 'execution-profile-mutant.ts'); writeFileSync(file, linked.replace(needle, needle.replace('while', 'if')));
    const mutant = await import(pathToFileURL(file).href);
    expect(mutant.closureDigest(root, ['large'])).not.toBe(legacy(['large']));
    expect(closureDigest(root, ['large'])).toBe(legacy(['large']));
  });
  test('missing-file errors remain errors, rather than a digest of a partial closure', () => {
    expect(() => closureDigest(root, ['does-not-exist'])).toThrow();
  });
});
