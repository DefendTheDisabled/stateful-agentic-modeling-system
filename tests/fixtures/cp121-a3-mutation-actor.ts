/** Isolated source mutants; assertion failure, never a loader error, is a kill. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
const [mutation = 'control', kind = 'host', which = 'control'] = process.argv.slice(2);
type Change = [string, string, string];
const changes: Record<string, Change[]> = {
  host_no_release: [['worker-host.ts', 'void source.channel.send(encodeRequestFrameFor(encodeServerGo(go))).then', 'void Promise.resolve().then']],
  host_null: [['worker-host.ts', 'permission === null ? null : parseServerGo(JSON.stringify(permission))',
    "permission === null ? { schema: 'sams.broker.linux-server-release/1', type: 'server_go', workerGeneration: guarded.workerGeneration, bootId: guarded.bootId, uid: guarded.uid, pidNamespace: guarded.pidNamespace, server: guarded.server, worker: guarded.worker } : parseServerGo(JSON.stringify(permission))"]],
  host_late: [['worker-host.ts', 'guarded.workerGeneration !== source.id', 'false']],
  host_deathproof: [['worker-host.ts', 'deathVerified = (await generation.custody.terminate(TREE_TERMINATION_EXIT_CODE)).ok;', 'deathVerified = true;']],
  host_dead: [['worker-host.ts', '!generation.reaped && !generation.dead', '!generation.reaped']],
  host_reaped: [['worker-host.ts', '!this.stopped && !generation.reaped && !generation.dead', '!this.stopped && !generation.dead']],
  host_stopped: [['worker-host.ts', '!this.stopped && !generation.reaped && !generation.dead', '!generation.reaped && !generation.dead']],
  host_ready: [['worker-host.ts', "generation.state === 'starting' && generation.incident.readyAtMs === null", 'true']],
  host_superseded: [['worker-host.ts', 'if (source !== generation) {', 'if (false) {'],
    ['worker-host.ts', 'this.generationState === generation && !this.stopped', '!this.stopped']],
  host_postpublication: [['worker-host.ts', '      if (!this.currentLinuxLlama(source)) return;\n      // No await', '      // No await']],
  host_wronggo: [['worker-host.ts', 'if (!go || !serverGoMatches(go, guarded)) {', 'if (!go) {']],
  host_unknown: [['worker-host.ts', 'if (!deathVerified) this.linuxLlamaDeathUnverified = true;', 'if (false) this.linuxLlamaDeathUnverified = true;']],
  host_cleanstop: [['worker-host.ts', "if (this.isLinuxLlama()) await this.terminateLinuxLlama(generation); // clean worker exit is not server death",
    "if (false) await this.terminateLinuxLlama(generation); // clean worker exit is not server death"]],
  host_unwind: [['worker-host.ts', "this.emit('worker_start_unwound', 'Linux start failed before READY');\n        await this.terminateLinuxLlama(generation);",
    "this.emit('worker_start_unwound', 'Linux start failed before READY');\n        await killChild('worker_start_unwound', 'seeded worker-only unwind');\n        await custody.dispose(); this.generationState = null;"]],
  publish: [['adapter-linux.ts', 'this.publish({ ...record, server });', '/* seeded missing server publication */']],
  prior: [['adapter-linux.ts', '!held || !this.ownerDead(record.server) || !current()', '!held || !current()']],
  death: [['adapter-linux.ts', 'if (!last.server) return true;', 'if (true) return true;']],
  worker_replacement: [['adapter-linux.ts', "if (this.kind === 'llama' && !this.ownerDead(record.server)) return null;", 'if (false) return null;']],
  retirement_fence: [['adapter-linux.ts', "if (this.kind === 'llama' && record.worker) this.#fenced.add(record.worker.generation);", '/* seeded absent retirement admission fence */']],
  termination_fence: [['adapter-linux.ts', 'backend.#fenced.add(workerGeneration); // before the first await', '/* seeded late termination fence */']],
  retired_first: [['adapter-linux.ts', "if (linuxRetirementCertificate(read.record)) return 'dead';", '/* seeded live retired supervisor blocks */']],
  confusable: [['linux-ownership.ts', "return record.phase === 'retired' && record.worker === null", 'return record.worker === null']],
  repair_null: [['linux-ownership.ts', 'for (const identity of [last.worker,', 'if (!last.worker) return { safe: true, last };\n  for (const identity of [last.worker,']],
  repair_server: [['linux-ownership.ts', "...(kind === 'llama' ? [last.server] : [])", '...[]']],
  gpu_generation_deadline: [['adapter-linux.ts', "async terminate(timeoutMs = backend.kind === 'llama' ? TREE_DEATH_VERIFICATION_MS : 5000)", 'async terminate(timeoutMs = 5000)']],
  gpu_repair_deadline: [['adapter-linux.ts', "async repair(timeoutMs = this.kind === 'llama' ? TREE_DEATH_VERIFICATION_MS : 5000)", 'async repair(timeoutMs = 5000)']],
  cpu_retire_fence: [['adapter-linux.ts', "if (this.kind === 'llama' && record.worker) this.#fenced.add(record.worker.generation);", 'if (record.worker) this.#fenced.add(record.worker.generation);'],
    ['adapter-linux.ts', "(this.kind === 'llama' && this.#fenced.has(worker.generation))", 'this.#fenced.has(worker.generation)']],
  server_relative_filter: [['linux-bootstrap.ts', 'minimumSeccompFilters: filters + 1', 'minimumSeccompFilters: 2']],
  silent_admission: [['worker-host.ts', "this.onWorkerGone('Linux server admission refused', source);\n          void this.terminateLinuxLlama(source);", '/* seeded old silent refusal */']],
};
const selected = changes[mutation]; assert(mutation === 'control' || selected, 'known mutant');
const installed = new Set<number>();
if (selected) plugin({ name: `cp121-a3-${mutation}`, setup(build) {
  build.onLoad({ filter: /[/\\](?:worker-host|adapter-linux|linux-ownership|linux-bootstrap)\.ts$/ }, async args => {
    let source = (await Bun.file(args.path).text()).replaceAll('\r\n', '\n');
    selected.forEach(([file, before, after], i) => { if (args.path.endsWith(file)) {
      assert.equal(source.split(before).length, 2, `unique mutant anchor ${mutation}/${i}`);
      source = source.replace(before, after); installed.add(i);
    } });
    return { contents: source, loader: 'ts' };
  });
} });
if (kind === 'host') await (await import('./cp121-host-checks.js')).hostCheck(which);
else await (await import('./cp121-custody-checks.linux.js')).custodyCheck(which);
if (selected) assert.equal(installed.size, selected.length, 'every source mutant installed');
console.log(JSON.stringify({ mutation, kind, which, verdict: 'invariants held' }));
