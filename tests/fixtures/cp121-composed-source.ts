/** Isolated, model-free SOURCE fixture. Never imported from src/, never a release flag.
 * Pins are fixture bytes, not claims about the Linux CUDA payload or model. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withoutCp121LinuxAdmission, withoutCp121LinuxVectorBinding } from './cp121-linux-binding.js';
export interface ComposedFixture { admission: boolean; gguf: { path: string; bytes: number; sha256: string };
  runtime: { path: string; bytes: number; sha256: string }[]; systemConfigPath?: string; mutant?: string; nativeAudit?: string }
export function installComposedSource(modelsRoot: string): void {
  const fixture = JSON.parse(readFileSync(join(modelsRoot, 'cp121-fixture.json'), 'utf8')) as ComposedFixture;
  const replace = (source: string, anchor: string, value: string) => { assert.equal(source.split(anchor).length, 2, 'fixture source anchor');
    return source.replace(anchor, value); };
  plugin({ name: 'cp121-a3-model-free-source', setup(build) {
    build.onLoad({ filter: /[/\\](?:(?:model-artifact-data|binding-admissions|llama-native|worker-llama|worker-host|election|supervisor-main|vector-space|space-broker)\.ts|llama-sentinels-data\.json)$/ }, async args => {
      let source = (await Bun.file(args.path).text()).replaceAll('\r\n', '\n');
      if (args.path.endsWith('llama-sentinels-data.json')) {
        const data = JSON.parse(source); data.modelSha256 = fixture.gguf.sha256;
        return { contents: `export default ${JSON.stringify(data)};`, loader: 'js' };
      }
      if (args.path.endsWith('model-artifact-data.ts')) {
        const match = /export const QWEN3_8B_GGUF: ModelArtifact = Object\.freeze\(\{[\s\S]*?\n\}\);/.exec(source); assert(match);
        source = replace(source, match[0], `export const QWEN3_8B_GGUF: ModelArtifact = Object.freeze(${JSON.stringify(fixture.gguf)});`);
        source = replace(source, 'return platform === \'linux\' ? LLAMA_CPP_FILES_LINUX : LLAMA_CPP_FILES.filter',
          `return platform === 'linux' ? ${JSON.stringify(fixture.runtime)} : LLAMA_CPP_FILES.filter`);
      } else if (args.path.endsWith('binding-admissions.ts') && !fixture.admission) {
        // The production table admits the Linux row (G1); 'unadmitted' removes it in this loader only.
        source = withoutCp121LinuxAdmission(source);
      } else if (args.path.endsWith('vector-space.ts') && !fixture.admission) {
        source = withoutCp121LinuxVectorBinding(source);
      } else if (args.path.endsWith('space-broker.ts') && !fixture.admission) {
        // CP122 refuses at composition as well as native start. The actor asserts that real precondition first;
        // this source-only transport arm must still reach the independent worker guard and host-gate mutant.
        source = replace(source, 'const refused = spaceBrokerPrecondition(space, options);', 'const refused = null;');
      } else if (args.path.endsWith('llama-native.ts') && fixture.systemConfigPath) {
        source = replace(source, "path = '/etc/llama.cpp/config.ini'", `path = ${JSON.stringify(fixture.systemConfigPath)}`);
        // Release item B (#9): a WSL test host has a real /dev/dxg and nvidia-smi, which never name the fixture GPU.
        // Fixture starts are native unless an arm passes its own stand-ins (cp121-native-audit-parent wsl modes).
        source = replace(source, "WSL_GPU_DEVICE = '/dev/dxg'", `WSL_GPU_DEVICE = ${JSON.stringify(join(modelsRoot, '..', 'cp121-absent-dxg'))}`);
      } else if (args.path.endsWith('worker-llama.ts')) {
        source = replace(source, 'executingInterpreterProof(import.meta.path,', 'executingInterpreterProof(Bun.main,');
        source = replace(source, 'if (import.meta.main) {', 'if (true) {');
        source = replace(source, 'void runLlamaWorker(options).then(() => process.exit(0)).catch(error => {',
          "void runLlamaWorker(options).then(() => process.exit(0)).catch(error => { require('node:fs').writeFileSync(require('node:path').join(options.modelsRoot, 'cp121-worker-error'), String((error as Error)?.stack ?? error));");
      } else if (args.path.endsWith('supervisor-main.ts')) {
        // The exact product composition root still selects custody kind, consumes
        // launch C and calls runSupervisor. Only the wrapper's script identity differs.
        assert.equal(source.split('executingInterpreterProof(import.meta.path,').length, 3, 'two platform entry receipts');
        source = source.replaceAll('executingInterpreterProof(import.meta.path,', 'executingInterpreterProof(Bun.main,');
        source = replace(source, 'if (import.meta.main) {', 'if (true) {');
        source = replace(source, "process.stderr.write(fatalLine('supervisor', error));",
          "require('node:fs').writeFileSync(require('node:path').join(parsed.value.runtimeDirectory, 'cp121-supervisor-error'), String((error as Error)?.stack ?? error));\n        process.stderr.write(fatalLine('supervisor', error));");
      }
      if (fixture.mutant === 'pre121-hostgate' && args.path.endsWith('worker-host.ts')) {
        source = replace(source, "|| provider !== (this.deps.custody.kind === 'llama' ? 'llamacpp-cuda' : 'cpu')", "|| provider !== 'cpu'");
      }
      if (fixture.mutant === 'nomic-provider' && args.path.endsWith('election.ts')) {
        source = replace(source, "|| executionProvider !== (custody.kind === 'llama' ? 'llamacpp-cuda' : 'cpu')",
          "|| (executionProvider !== 'webgpu' && executionProvider !== (custody.kind === 'llama' ? 'llamacpp-cuda' : 'cpu'))");
      }
      if (fixture.nativeAudit && args.path.endsWith('llama-native.ts')) {
        const mode = fixture.nativeAudit, marker = join(modelsRoot, '..', 'cp121-audit-shim-mode');
        if (mode === 'native-early' || mode.startsWith('native-xattr')) {
          source = replace(source, "if (spec && !spec.ok) throw new LlamaFailure('model_setup_refused', 'settings');",
            "if (spec && !spec.ok) throw new LlamaFailure('model_setup_refused', 'settings');\n" +
            `if (spec?.ok && ${mode === 'native-xattr-server' ? '!probe' : 'true'}) { const i = spec.spec.arguments.findIndex(a => a.endsWith('/llama-shim.ts')); if (i < 0) throw new Error('fixture shim entry'); (spec.spec.arguments as string[])[i] = ${JSON.stringify(join(import.meta.dir, 'embedding-broker/cp121-audit-shim.ts'))}; }`);
        }
        if (mode === 'native-packet') source = replace(source, 'input.write(packet); await input.end();',
          `if (require('node:fs').readFileSync(${JSON.stringify(marker)}, 'utf8') === 'packet') throw new Error('fixture_packet_write_failure'); input.write(packet); await input.end();`);
        if (fixture.mutant === 'soft-kill') source = replace(source, "kill() { child.kill('SIGKILL'); }", 'kill() { child.kill(); }');
      }
      if (fixture.mutant === 'old-handshake-settings' && args.path.endsWith('llama-native.ts')) source = replace(source,
        '    throw error;\n  } finally { held?.close(); }', "    throw new LlamaFailure('model_setup_refused', 'settings');\n  } finally { held?.close(); }");
      if (fixture.mutant === 'deterministic-transient' && args.path.endsWith('llama-native.ts')) source = replace(source,
        "throw new LlamaFailure('model_setup_refused', 'system_config');", "throw new LlamaFailure('gpu_incident');");
      if (fixture.mutant === 'stop-on-guarded' && args.path.endsWith('worker-host.ts')) source = replace(source,
        'const permission = custody.admitServer(', 'void this.stop();\n      const permission = custody.admitServer(');
      return { contents: source, loader: 'ts' };
    });
  } });
}
