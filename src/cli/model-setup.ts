/** CP-stm-097 B §5.8: SAMS model setup in the foreground, without the OpenCode service.
 *   bun <SAMS package>/src/cli/model-setup.ts check [<option>] | install <option> [--from <folder>] | status
 *     [--models-root <absolute path>] [--runtime-root <absolute path>]
 * It runs the same module, claims and job records as the sams_model_setup tool. It cannot see the service's
 * configuration, so outcomes are provision-only; sams_status reports the service's model folder and broker root to match. */
import { isAbsolute } from 'node:path';
import { checkText, installJob, jobResultText, setupRoots, type SetupContext } from '../embedding/setup/tool.js';
import { inspectOption, setupOptions } from '../embedding/setup/catalog.js';
import { currentJobView, type JobHandle } from '../embedding/setup/install.js';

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
export async function main(argv: readonly string[], print: (text: string) => void = text => console.log(text)): Promise<number> {
  let parsed;
  try { parsed = parse(argv); } catch (error) { print((error as Error).message); return 2; }
  const { command, option, flags } = parsed;
  const ctx: SetupContext = { platform: process.platform, arch: process.arch, environment: process.env,
    ...(flags['models-root'] ? { modelsRoot: flags['models-root'] } : {}), ...(flags['runtime-root'] ? { runtimeRoot: flags['runtime-root'] } : {}) };
  if (command === 'check') { print(await checkText(ctx, option)); return 0; }
  if (command === 'status') {
    const r = setupRoots(ctx), root = r.modelsRoot;
    print(`Model folder (M): ${root}`);
    print(`Broker runtime (R): ${r.runtimeRoot ?? `invalid (${r.refusal?.action ?? 'unresolved'})`}`);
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
