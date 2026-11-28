/** CP-stm-097 B §5.8: SAMS model setup in the foreground, without the OpenCode service.
 *   bun <SAMS package>/src/cli/model-setup.ts check [<option>] | install <option> [--from <folder>] | status
 *     [--models-root <absolute path>] [--runtime-root <absolute path>]
 * It runs the same module, claims and job records as the sams_model_setup tool. Its outcomes use the SAMS settings
 * this shell resolves, read as the service reads them and writing nothing; a service started with another environment
 * reads its own, so inside OpenCode the tool's check is authoritative. sams_status reports the service's model folder
 * and broker root to match. */
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../plugin/config.js';
import type { EmbeddingConfigLayers } from '../embedding/setup/plan.js';
import { checkText, installJob, jobResultText, setupRoots, type SetupContext } from '../embedding/setup/tool.js';
import { inspectOption, setupOptions } from '../embedding/setup/catalog.js';
import { currentJobView, type JobHandle } from '../embedding/setup/install.js';
import { samsDefaultFolderSegments } from '../embedding/broker/runtime-root.js';

/** The embedding-selection layers this shell's environment resolves: the home sams.json (and OPENCODE_CONFIG_DIR's),
 * read with persist:false, so nothing is created or backfilled. The first run's guidance needs real outcomes and a
 * recommendation (release K-03 made this command the first step); null if the settings cannot be read. No project
 * layer: the path given names no folder. */
export function shellLayers(environment: NodeJS.ProcessEnv = process.env): EmbeddingConfigLayers | null {
  const embeddingLayers: { value?: EmbeddingConfigLayers } = {};
  try {
    resolveConfig(join(tmpdir(), `sams-model-setup-no-project-${randomUUID()}`), environment,
      { persist: false, sources: [], ignoredKeys: [], embeddingLayers });
  } catch { return null; }
  return embeddingLayers.value ?? null;
}
export const SHELL_LAYERS_NOTE = 'These outcomes use the SAMS settings this shell resolves; the OpenCode service reads its own, '
  + 'so inside OpenCode sams_model_setup check is authoritative.';

const USAGE = 'usage: model-setup.ts check [<option>] | install <option> [--from <folder>] | status [--models-root <path>] [--runtime-root <path>]';
function parse(argv: readonly string[]) {
  const positional: string[] = [], flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const value = argv[++i];
      if (!['--from', '--models-root', '--runtime-root'].includes(arg) || value === undefined) throw new Error(USAGE);
      if (!isAbsolute(value)) throw new Error(`${arg} must be an absolute path`);
      flags[arg.slice(2)] = value;
    } else positional.push(arg);
  }
  return { command: positional[0], option: positional[1], flags };
}
/** The first-run steps (release K-03): with no SAMS entry or no projectRoots, SAMS is off, so this command, run from the
 * clone, is where a new user starts. It prints the entry; it writes no OpenCode configuration. */
export function firstRunText(cloneRoot: string = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'),
  platform: string = process.platform): string {
  const entry = { package: cloneRoot.replace(/\\/g, '/'), options: { projectRoots: ['<absolute folder holding your projects>'], projectRootsExclude: [] } };
  // The launcher home's default folders, named with the same segments the resolvers use.
  const models = ['<launcher home>', 'cache', ...samsDefaultFolderSegments('models', platform)].join('/');
  const runtime = ['<launcher home>', 'state', ...samsDefaultFolderSegments('broker', platform)].join('/');
  return ['', 'Turning SAMS on in OpenCode',
    'SAMS is off until you name your project folders: it runs only in folders inside the projectRoots you set, never in your home folder or at a drive root.',
    `1. Before OpenCode first loads SAMS, run \`bun install --frozen-lockfile\` in ${entry.package} with Bun 1.4.4 or a later Bun 1 release.`,
    '2. Add this entry to the "plugins" array of the OpenCode config file your OpenCode loads (opencode.json or opencode.jsonc in OpenCode\'s config folder, '
      + 'or the file OPENCODE_CONFIG names if your launcher sets it). '
      + 'Replace the placeholder with the folders that hold your projects; projectRootsExclude lists folders inside them to leave out:',
    `   ${JSON.stringify(entry)}`,
    '3. Restart OpenCode once to apply the entry and the roots. A model installed with this command is used from that start only if '
      + 'it went to the folders the OpenCode service uses and the service\'s settings select it: under the acf-opencode launcher\'s '
      + `default layout, run check and install with --models-root ${models} and --runtime-root `
      + `${runtime} (absolute paths; or the service's SAMS_MODELS_ROOT and SAMS_BROKER_RUNTIME_DIR if it sets them), `
      + 'and apply any configuration change check names. Or install inside OpenCode with sams_model_setup after this start and '
      + 'restart once more. docs/requirements-and-setup.md (Installing) describes both.',
    'Then, in OpenCode, sams_model_setup check names any configuration change the installed option needs. '
      + 'The first session in a new project asks whether it has earlier state before adopting it.'].join('\n');
}
export async function main(argv: readonly string[], print: (text: string) => void = text => console.log(text)): Promise<number> {
  let parsed;
  try { parsed = parse(argv); } catch (error) { print((error as Error).message); return 2; }
  const { command, option, flags } = parsed;
  const ctx: SetupContext = { platform: process.platform, arch: process.arch, environment: process.env,
    layers: () => shellLayers(process.env), layersNote: SHELL_LAYERS_NOTE,
    ...(flags['models-root'] ? { modelsRoot: flags['models-root'] } : {}), ...(flags['runtime-root'] ? { runtimeRoot: flags['runtime-root'] } : {}) };
  if (command === 'check') { print(await checkText(ctx, option) + (option ? '' : firstRunText())); return 0; }
  if (command === 'status') {
    const r = setupRoots(ctx), root = r.modelsRoot;
    print(`Model folder (M): ${root}`);
    print(`Broker runtime (R): ${r.runtimeRoot ?? `invalid (${r.refusal?.action ?? 'unresolved'})`}`);
    if (r.runtimeRefusal) print(`Meaning search cannot start here (keyword search still works): ${r.runtimeRefusal}`);
    if (root === '(invalid)') { print(r.refusal?.action ?? 'The model folder setting is invalid.'); return 1; }
    for (const candidate of setupOptions(ctx.platform, ctx.arch)) print(`- ${candidate.id}: ${(await inspectOption(root, candidate)).state}`);
    const view = await currentJobView(root);
    print(view ? `Latest setup job ${view.job.id} (${view.job.option}): ${view.display}${view.job.cause ? ` (${view.job.cause})` : ''}${view.job.outcome ? ` — ${view.job.outcome}` : ''}`
      : 'No setup job recorded.');
    return 0;
  }
  if (command !== 'install' || !option) { print(USAGE); return 2; }
  // An interrupt before admission stops admission; after it, it cancels the admitted job (whose partials are kept).
  const abort = new AbortController();
  let job: JobHandle | undefined;
  const onInterrupt = () => { if (job) job.abort.abort(new DOMException('cancelled', 'AbortError')); else abort.abort(new DOMException('cancelled', 'AbortError')); };
  process.on('SIGINT', onInterrupt);
  try {
    // The roots this process resolves, which a service started with the same environment resolves too (audit R2-11).
    const r = setupRoots(ctx);
    print(`Model folder (M): ${r.modelsRoot}; broker runtime (R): ${r.runtimeRoot ?? `invalid (${r.refusal?.action ?? 'unresolved'})`}`);
    const admitted: { readonly text: string; readonly job?: JobHandle } = await installJob(ctx, option, flags.from, null, abort.signal)
      .catch(error => {
        if (abort.signal.aborted) return { text: 'Cancelled before the install started; nothing was changed.' };
        throw error;
      });
    print(admitted.text);
    job = admitted.job;
    if (!job) return 1; // refused, busy, claimed elsewhere or cancelled: nothing was installed
    const record = await job.done;
    print(jobResultText(record));
    // A result whose record could not be written is not a success, whatever was installed (audit R2-01).
    return !record.recordUnwritten && (record.state === 'installed' || record.state === 'measured') ? 0 : 1;
  } finally { process.off('SIGINT', onInterrupt); }
}
if (import.meta.main) process.exit(await main(process.argv.slice(2)));
