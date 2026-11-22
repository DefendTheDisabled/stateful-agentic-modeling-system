/** CP-stm-108 C21 as amended by §12.5 S4: the `space` maintenance commands. Explicit database; no provider is composed,
 * nothing is embedded and no migration runs.
 *
 *   status                      read-only (PRAGMA query_only): each consumer's active, target and retained families
 *   status --all --federation   read-only over every active registered project, so lagging projects are visible
 *   pin <space>                 the consumers follow <space> instead of this computer's selection (stream B pinSpace)
 *   follow                      clear the pin; this computer's selection applies again (followSelection)
 *   rollback                    swap active and retained and pin the restored space (rollbackSpace)
 *
 * pin, follow and rollback need --reason and are the lead agent's, on the user's decision or one recorded in
 * state-model by SAMS's maintainers. They record intent only: this script passes canServe = () => false, so it never
 * creates or fills a target; the running plugin's next drain pass (at every open and every drain nudge) reconciles with
 * real servability. The computer's selection is read from computer configuration exactly as the plugin reads it.
 */
import { Database } from 'bun:sqlite';
import { basename, join, resolve } from 'node:path';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { loadExtensions } from '../src/core/database.js';
import { getRegisteredProjects } from '../src/core/federation.js';
import { hostXdgDir } from '../src/plugin/config.js';
import { resolveEmbeddingMode } from '../src/embedding/mode.js';
import { resolveEmbeddingSpaceSelection, type EmbeddingSpaceSelection } from '../src/embedding/space-selection.js';
import { VECTOR_CONSUMERS, type VectorConsumer } from '../src/embedding/space-families.js';
import { followSelection, pinSpace, rollbackSpace, type CommandResult, type SpaceSwitchEnvironment } from '../src/lifecycle/space-switch.js';
import { consumerSpaceReport } from '../src/read/embedding-status.js';

const usage = [
  'bun --no-env-file scripts/vector-space.ts --db <existing sams.db> status',
  'bun --no-env-file scripts/vector-space.ts status --all --federation <existing federation.db>',
  'bun --no-env-file scripts/vector-space.ts --db <existing sams.db> pin <space label or full ID> [--consumer state|files|sessions] --reason "<why>"',
  'bun --no-env-file scripts/vector-space.ts --db <existing sams.db> follow [--consumer state|files|sessions] --reason "<why>"',
  'bun --no-env-file scripts/vector-space.ts --db <existing sams.db> rollback [--consumer state|files|sessions] --reason "<why>"',
];
/** Shown with every mutating command (§2.14). */
export const NOT_AN_OUTAGE_REMEDY = 'Not an outage remedy: an outage recovers by itself, and a pin or rollback holds the project on that model until someone runs `space follow`.';
export const COMMAND_AUTHORITY = 'pin, follow and rollback are for the lead agent only, acting on the user\'s decision or on one recorded in state-model by SAMS\'s maintainers (the agents of the state-model project, which develops SAMS).';
const INTENT_ONLY = 'This command records intent only; the plugin creates or fills any family when a window on this project next runs its drain pass (at each open and drain nudge).';

type Command = 'status' | 'pin' | 'follow' | 'rollback';
export interface VectorSpaceArgs {
  readonly command: Command;
  readonly database?: string;
  readonly federation?: string;
  readonly all: boolean;
  readonly space?: string;
  readonly consumers?: readonly VectorConsumer[];
  readonly reason?: string;
}

function refuseSecretPath(path: string): void {
  const name = basename(path).toLowerCase();
  if (name.startsWith('.env') || name === 'opencode.db') throw new Error('Only an explicit SAMS database may be named');
}

export function parseVectorSpaceArgs(args: readonly string[]): VectorSpaceArgs {
  let database: string | undefined, federation: string | undefined, reason: string | undefined, command: Command | undefined;
  let space: string | undefined, all = false;
  const consumers: VectorConsumer[] = [];
  for (let i = 0; i < args.length; i++) {
    const argument = args[i]!;
    if (argument === '--db' || argument === '--federation' || argument === '--reason' || argument === '--consumer') {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${argument}`);
      if (argument === '--db') { if (database) throw new Error('Supply --db once'); database = resolve(value); }
      else if (argument === '--federation') { if (federation) throw new Error('Supply --federation once'); federation = resolve(value); }
      else if (argument === '--reason') { if (reason !== undefined) throw new Error('Supply --reason once'); reason = value; }
      else {
        if (!(VECTOR_CONSUMERS as readonly string[]).includes(value)) throw new Error(`--consumer must be one of ${VECTOR_CONSUMERS.join(', ')}`);
        if (!consumers.includes(value as VectorConsumer)) consumers.push(value as VectorConsumer);
      }
    } else if (argument === '--all') all = true;
    else if (argument.startsWith('--')) throw new Error(`Unknown argument ${argument}`);
    else if (!command) {
      if (!['status', 'pin', 'follow', 'rollback'].includes(argument)) throw new Error(`Unknown command ${argument}`);
      command = argument as Command;
    } else if (command === 'pin' && space === undefined) space = argument;
    else throw new Error(`Unexpected argument ${argument}`);
  }
  if (!command) throw new Error('Name a command: status, pin, follow or rollback');
  if (command === 'status') {
    if (reason !== undefined || consumers.length) throw new Error('status takes no --reason or --consumer');
    if (all) {
      if (!federation) throw new Error('status --all needs --federation <federation.db>');
      if (database) throw new Error('status --all reads the federation; omit --db');
      refuseSecretPath(federation);
      return { command, federation, all };
    }
    if (federation) throw new Error('--federation is used only with status --all');
  } else {
    if (all || federation) throw new Error(`${command} works on one database; --all and --federation are for status`);
    if (command === 'pin' && !space) throw new Error('pin needs a space: a label or a full space ID');
    if (reason === undefined || !reason.trim()) throw new Error(`${command} needs --reason "<why>"`);
  }
  if (!database) throw new Error('--db is required; no project or database is selected implicitly');
  refuseSecretPath(database);
  return { command, database, all, ...(space ? { space } : {}), ...(consumers.length ? { consumers } : {}),
    ...(reason !== undefined ? { reason } : {}) };
}

function readJson(path: string | null): Record<string, unknown> | null {
  if (!path) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}
/** The computer layers the plugin reads for embedding_gpu_space, embedding_retired_spaces and the mode (config.ts:
 * global {XDG_CONFIG_HOME}/opencode/sams.json, then OPENCODE_CONFIG_DIR/sams.json). Read-only: unlike the plugin's
 * config load, this never creates or backfills a configuration file. */
export function computerSpaceSettings(environment: NodeJS.ProcessEnv = process.env, platform: string = process.platform):
  { readonly selection: EmbeddingSpaceSelection; readonly mode: 'gpu' | 'cpu_only' } {
  const global = readJson(join(hostXdgDir('config', environment), 'opencode', 'sams.json'));
  const custom = readJson(environment.OPENCODE_CONFIG_DIR ? join(environment.OPENCODE_CONFIG_DIR, 'sams.json') : null);
  return { selection: resolveEmbeddingSpaceSelection({ global, custom }), mode: resolveEmbeddingMode({ global, custom, platform }).mode };
}

function existingFile(path: string): boolean {
  try { return existsSync(path) && statSync(path).isFile(); } catch { return false; }
}
function openForCommand(path: string, options: { readonly: true } | { create: false; readwrite: true }) {
  const db = new Database(path, options);
  // Guard each open connection, and detach when it closes (status --all opens one project at a time).
  const close = () => {
    db.close(true);
    process.off('exit', close);
  };
  process.on('exit', close);
  return { db, close };
}

function openReadOnly(path: string) {
  const opened = openForCommand(path, { readonly: true });
  const { db } = opened;
  try { db.exec('PRAGMA busy_timeout=2000'); db.exec('PRAGMA query_only=ON'); loadExtensions(db); return opened; }
  catch (error) { opened.close(); throw error; }
}
function selectionView(settings: ReturnType<typeof computerSpaceSettings>) {
  return { gpu_space: settings.selection.gpuSpace, retired_spaces: settings.selection.retiredSpaces, mode: settings.mode };
}

export async function runVectorSpaceCli(args = process.argv.slice(2), environment: NodeJS.ProcessEnv = process.env): Promise<number> {
  let parsed: VectorSpaceArgs;
  try { parsed = parseVectorSpaceArgs(args); }
  catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'Invalid arguments', usage }));
    return 2;
  }
  const named = parsed.all ? parsed.federation! : parsed.database!;
  if (!existingFile(named)) {
    console.error(JSON.stringify({ error: 'The named database must already exist; nothing was created', usage }));
    return 2;
  }
  const settings = computerSpaceSettings(environment);
  if (parsed.command === 'status' && parsed.all) return statusAll(parsed.federation!, settings);
  let opened: ReturnType<typeof openForCommand> | undefined;
  try {
    if (parsed.command === 'status') {
      opened = openReadOnly(parsed.database!);
      const { db } = opened;
      const report = consumerSpaceReport(db, { selection: settings.selection, mode: settings.mode, local: false });
      console.log(JSON.stringify({ database: parsed.database, this_computer: selectionView(settings),
        ...(report ? { consumers: report.consumers, ...(report.anomalies.length ? { anomalies: report.anomalies } : {}) }
          : { consumers: 'not_migrated: this database is not yet at migration 21; it is opened by a current build first' }) }, null, 2));
      return 0;
    }
    opened = openForCommand(parsed.database!, { create: false, readwrite: true });
    const { db } = opened;
    db.exec('PRAGMA busy_timeout=2000');
    const vecLoaded = loadExtensions(db).vecLoaded;
    const env: SpaceSwitchEnvironment = { selection: settings.selection, mode: settings.mode, canServe: () => false, vecLoaded,
      backstopFederation: { kind: 'unknown' } };
    const consumers = parsed.consumers ?? VECTOR_CONSUMERS;
    const results: CommandResult[] = parsed.command === 'pin' ? pinSpace(db, parsed.space!, parsed.reason!, env, consumers)
      : parsed.command === 'follow' ? followSelection(db, parsed.reason!, env, consumers)
        : rollbackSpace(db, parsed.reason!, env, consumers);
    const report = consumerSpaceReport(db, { selection: settings.selection, mode: settings.mode, local: false });
    console.log(JSON.stringify({ database: parsed.database, command: parsed.command, reason: parsed.reason,
      ...(parsed.space ? { space: parsed.space } : {}), this_computer: selectionView(settings),
      results: results.map(result => result.ok ? { consumer: result.consumer, changed: result.changed }
        : { consumer: result.consumer, refused: result.reason }),
      ...(report ? { consumers: report.consumers } : {}),
      intent: INTENT_ONLY, authority: COMMAND_AUTHORITY, note: NOT_AN_OUTAGE_REMEDY }, null, 2));
    return results.every(result => result.ok) ? 0 : 1;
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'vector-space command failed',
      boundary: 'No embedding, migration or primary-content change is attempted.' }));
    return 1;
  } finally { opened?.close(); }
}

function statusAll(federationPath: string, settings: ReturnType<typeof computerSpaceSettings>): number {
  let federation: ReturnType<typeof openForCommand> | undefined;
  try {
    federation = openForCommand(federationPath, { readonly: true });
    const fed = federation.db;
    fed.exec('PRAGMA busy_timeout=2000'); fed.exec('PRAGMA query_only=ON');
    const projects = getRegisteredProjects(fed).filter(project => project.active);
    const out: Record<string, unknown>[] = [];
    for (const project of projects) {
      const path = join(project.path, project.db_relative);
      let opened: ReturnType<typeof openForCommand> | undefined;
      try {
        if (!existingFile(path)) { out.push({ project: project.name, unavailable: 'database not found' }); continue; }
        opened = openReadOnly(path);
        const { db } = opened;
        const report = consumerSpaceReport(db, { selection: settings.selection, mode: settings.mode, local: false });
        out.push({ project: project.name, ...(report ? { consumers: report.consumers } : { consumers: 'not_migrated' }) });
      } catch (error) {
        out.push({ project: project.name, unavailable: error instanceof Error ? error.message : 'unreadable' });
      } finally { opened?.close(); }
    }
    console.log(JSON.stringify({ federation: federationPath, this_computer: selectionView(settings), projects: out,
      observation: 'Each project moves only while a window on it is open; a project rarely opened stays on its old model longer.' }, null, 2));
    return 0;
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'Federation unreadable' }));
    return 1;
  } finally { federation?.close(); }
}

if (import.meta.main) process.exitCode = await runVectorSpaceCli();
