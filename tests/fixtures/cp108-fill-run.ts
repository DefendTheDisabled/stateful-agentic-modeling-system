/** CP-stm-108 stream F runner: runs one cp108-fill-harness.ts step in its own process with an isolated environment
 * (XDG, home, app data and temp under <run-root>/env), so no live log, runtime directory, configuration or database is
 * touched. The model root M and the owned receipt are passed explicitly by the step's own arguments.
 *   bun tests/fixtures/cp108-fill-run.ts <run-root> <step-name> <harness command and args...>
 * Writes <run-root>/<step-name>.log (stdout + stderr) and exits with the step's code.
 * Author: Associate-Opus (CP-108 stream F, ses_e6b8d49bfffeS4rZX9DpabU8ns) 2026-10-31 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const [root, name, ...rest] = process.argv.slice(2);
if (!root || !isAbsolute(root) || !name || !rest.length) throw new Error('usage: cp108-fill-run.ts <abs run-root> <step> <command ...>');
const envRoot = join(root, 'env');
const dirs = { config: 'xdg-config', state: 'xdg-state', cache: 'xdg-cache', data: 'xdg-data', home: 'home', appData: 'appdata',
  local: 'localappdata', temp: 'temp', oc: 'opencode-config', ws: 'workspace' };
for (const d of Object.values(dirs)) mkdirSync(join(envRoot, d), { recursive: true });
const keep = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER', 'OS', 'ProgramFiles', 'ProgramW6432', 'CommonProgramFiles', 'ProgramData', 'SystemDrive'];
const env: Record<string, string> = Object.fromEntries(keep.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]!]));
Object.assign(env, {
  XDG_CONFIG_HOME: join(envRoot, dirs.config), XDG_STATE_HOME: join(envRoot, dirs.state), XDG_CACHE_HOME: join(envRoot, dirs.cache),
  XDG_DATA_HOME: join(envRoot, dirs.data), HOME: join(envRoot, dirs.home), USERPROFILE: join(envRoot, dirs.home), APPDATA: join(envRoot, dirs.appData),
  LOCALAPPDATA: join(envRoot, dirs.local), TMP: join(envRoot, dirs.temp), TEMP: join(envRoot, dirs.temp), TMPDIR: join(envRoot, dirs.temp),
  OPENCODE_DB: join(envRoot, 'opencode.db'), OPENCODE_CONFIG_DIR: join(envRoot, dirs.oc), SAMS_WORKSPACE_ROOT: join(envRoot, dirs.ws), SAMS_DTD_ROOT: '',
  CP108_FILL_ISOLATED: '1',
});
const started = new Date().toISOString();
const proc = Bun.spawn(['bun', '--no-env-file', join(import.meta.dir, 'cp108-fill-harness.ts'), ...rest], { env, cwd: root, stdout: 'pipe', stderr: 'pipe' });
const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
const code = await proc.exited;
writeFileSync(join(root, `${name}.log`), `started ${started}\nfinished ${new Date().toISOString()}\nexit ${code}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`);
console.log(`${name}: exit ${code}`);
process.exit(code);
