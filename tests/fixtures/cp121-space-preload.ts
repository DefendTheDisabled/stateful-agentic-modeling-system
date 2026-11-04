/** Tests-only source mutants. No product import, flag or admission row. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
const mutation = (globalThis as any)[Symbol.for('cp121-test-space-mutant')] ?? 'control';
const changes: Record<string, [string, string, string]> = {
  platform: ['space-broker.ts', "!['win32', 'linux'].includes(platform.os)", "platform.os !== 'win32'"],
  watch: ['space-refusal.ts', "const artifacts = platform === 'linux' ? [QWEN3_8B_GGUF, ...llamaRuntimeArtifacts('linux')] : QWEN3_8B_ARTIFACTS;",
    'const artifacts = QWEN3_8B_ARTIFACTS;'],
  recovery: ['space-query.ts', 'const dir = spaceRuntimeDirectory(options.runtimeRoot ?? resolveRuntimeDirectoryWithBranch().path, QWEN3_8B_SPACE);',
    "const dir = spaceRuntimeDirectory(options.runtimeRoot ?? resolveRuntimeDirectoryWithBranch().path, QWEN3_8B_SPACE).split('/linux/').slice(0, -1).join('/linux/');"],
  status: ['embedding-status.ts', 'return spaceRuntimeDirectory(resolveRuntimeDirectoryWithBranch().path, QWEN3_8B_SPACE);',
    "return spaceRuntimeDirectory(resolveRuntimeDirectoryWithBranch().path, QWEN3_8B_SPACE).split('/linux/').slice(0, -1).join('/linux/');"],
};
const change = changes[mutation]; assert(mutation === 'control' || change, 'known space mutant');
if (change) plugin({ name: `cp121-space-${mutation}`, setup(build) {
  build.onLoad({ filter: /[/\\](?:space-broker|space-refusal|space-query|embedding-status)\.ts$/ }, async args => {
    let source = (await Bun.file(args.path).text()).replaceAll('\r\n', '\n');
    if (args.path.endsWith(change[0])) {
      assert.equal(source.split(change[1]).length, 2, 'unique space mutant anchor'); source = source.replace(change[1], change[2]);
    }
    return { contents: source, loader: 'ts' };
  });
} });
