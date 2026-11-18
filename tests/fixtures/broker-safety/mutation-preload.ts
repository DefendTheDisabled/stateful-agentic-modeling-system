/** In-memory mutants only: never edits the checkout or its dependency tree. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';

const root = process.env.SAMS_TEST_ISOLATION_ROOT!;
const id = JSON.parse(readFileSync(join(root, 'mutation.json'), 'utf8')).id as string;
writeFileSync(join(root, 'preload-ran'), id);
writeFileSync(join(root, `preload-${process.pid}.json`), JSON.stringify({ id, pid: process.pid }));
const changes: Record<string, [string, string, string]> = {
  envelope: ['protocol.ts', "if (typeof o.protocolVersion === 'string' && o.protocolVersion.length > 0 && o.protocolVersion !== PROTOCOL_VERSION)", 'if (false)'],
  classification: ['client.ts', "this.settle(connection, { status: 'protocol_incompatible', detail: 'protocolVersion mismatch' });", "this.settle(connection, { status: 'proof_failed', detail: 'protocolVersion mismatch' });"],
  triage: ['monitor.ts', "case 'protocol_incompatible':\n      return 'protocol_incompatible';", "case 'protocol_incompatible':\n      return null;"],
  'first-probe': ['monitor.ts', "if (first.kind !== 'failed') return settleNonDestructive(first);", "if (first.kind !== 'failed' && first.kind !== 'protocol_incompatible') return settleNonDestructive(first);"],
  'second-probe': ['monitor.ts', "if (second.kind !== 'failed') return settleNonDestructive(second);", "if (second.kind !== 'failed' && second.kind !== 'protocol_incompatible') return settleNonDestructive(second);"],
  liveness: ['election.ts', "return { liveness: 'alive', detail: 'authenticated peer uses another protocol' };", "return fromTree(runtimeDirectory, 'mutant ignores authenticated mismatch');"],
  'm2-no-job': ['adapter-win32.ts', 'w32.spawnSuspended(rendered.commandLine, rendered.environmentBlock, request.workingDirectory, outer)', 'w32.spawnSuspended(rendered.commandLine, rendered.environmentBlock, request.workingDirectory)'],
};
assert.ok(id === 'control' || id === 'm2-control' || id === 'm2-late-resume' || changes[id]);
plugin({ name: `broker-safety-${id}`, setup(build) {
  build.onLoad({ filter: /[\\/]src[\\/]embedding[\\/]broker[\\/](adapter-win32|protocol|client|monitor|election)\.ts$/u }, ({ path }) => {
    const change = changes[id];
    const source = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
    const markApplied = () => {
      writeFileSync(join(root, 'mutation-applied'), id);
      writeFileSync(join(root, `mutation-application-${process.pid}.json`), JSON.stringify({ id, pid: process.pid, path }));
    };
    if (id === 'm2-late-resume' && basename(path) === 'adapter-win32.ts') {
      const resume = source.match(/      const priorSuspendCount = w32\.resumeThread\(spawned\.thread\);\n      if \(priorSuspendCount !== 1\) \{[\s\S]+?      onSupervisorSpawnStep\?\.\('after-resume', spawned\.pid\);\n/gu);
      assert.equal(resume?.length, 1, 'exactly one production resume block');
      const afterClose = "      onSupervisorSpawnStep?.('after-close', spawned.pid);";
      assert.equal(source.split(afterClose).length - 1, 1);
      markApplied();
      return { contents: source.replace(resume![0]!, '').replace(afterClose, `${afterClose}\n${resume![0]}`), loader: 'ts' };
    }
    if (!change || basename(path) !== change[0]) return { contents: source, loader: 'ts' };
    assert.equal(source.split(change[1]).length - 1, 1, `mutant ${id} must match exactly once`);
    markApplied();
    return { contents: source.replace(change[1], change[2]), loader: 'ts' };
  });
} });
