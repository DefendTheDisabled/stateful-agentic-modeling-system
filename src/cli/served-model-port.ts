#!/usr/bin/env bun
/**
 * CP-stm-126 C8: the history port's operator CLI. Per project and independently: plan, apply, verify, compensate, and the
 * regroup of old blended profiles. Every evidence file is create-only. Running it against real project databases needs
 * Sean's go (state-model:2149, :1189); write commands refuse a database outside OpenCode's Temp root and the configured
 * OPENCODE_WORK_DIR unless the operator names the plan's digest with --confirm-real.
 */
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mkdirSync, readFileSync } from 'node:fs';
import { closeExactSnapshotConnection, openExistingDatabaseForExactSnapshot, openExistingDatabaseReadOnlyForVerification }
  from '../migration/exact-snapshot.js';
import { applyPlan, applyRegroup, buildPlan, compensatePlan, inverseRegroup, loadProjection, readPlan, sha256, verifyPlan,
  verifyRegroup, writeCreateOnly, PortRefusedError, type ConfigTimeline, type PortPlan } from '../migration/served-model-port.js';
import { buildTimeline, extractProjection, makeCopies, readJson, type RunManifest } from '../migration/served-model-port-sources.js';

export const SERVED_MODEL_PORT_HELP = `
CP-stm-126 history port (served model of past assessments; old blended profiles regrouped as history)

  copies     --registry <federation.db> --out <dir>             WAL-safe copies of every registered database; <dir>/run.json
  timeline   --repo <config repo> --v1-rev <rev> --v2-rev <rev> --out <file>
  extract    --run <run.json> --host <v1 opencode.db> --out <dir>   projection + double derivation (read-only host)
  plan       --run <run.json> --projection <dir> --timeline <file> --apply-to copy|source --out <dir> [--project <uuid>]...
  apply      --plan <file> [--evidence <dir>] [--confirm-real <plan digest>]
  verify     --plan <file> [--evidence <dir>]
  compensate --plan <file> --authorize <plan digest> [--evidence <dir>] [--confirm-real <plan digest>]
  regroup    --plan <file> (--apply | --verify | --inverse) --actor <id> --session <id> [--evidence <dir>] [--confirm-real <digest>]

Each project is its own transaction; one project's CONFLICT does not affect another. Re-plan = plan again.
`.trim();

type Args = { command: string; flags: Map<string, string[]>; switches: Set<string> };
export function parseArgs(argv: string[]): Args {
  const [command = 'help', ...rest] = argv;
  const flags = new Map<string, string[]>();
  const switches = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) throw new PortRefusedError(`unexpected argument ${token}`);
    const name = token.slice(2);
    if (['apply', 'verify', 'inverse'].includes(name)) { switches.add(name); continue; }
    const value = rest[++i];
    if (value === undefined || value.startsWith('--')) throw new PortRefusedError(`--${name} needs a value`);
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { command, flags, switches };
}
const one = (args: Args, name: string, required = true): string => {
  const values = args.flags.get(name);
  if (!values?.length) { if (required) throw new PortRefusedError(`--${name} is required`); return ''; }
  if (values.length > 1) throw new PortRefusedError(`--${name} given twice`);
  return values[0];
};

export const TEMP_ROOT = resolve(process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : join(process.env.TMPDIR ?? '/tmp', 'opencode'));
/** Write commands refuse a real database unless the operator names the plan digest (the real run is Sean's go). */
export function assertWritable(path: string, plan: PortPlan, confirm: string, tempRoot = TEMP_ROOT): void {
  const roots = [tempRoot, process.env.OPENCODE_WORK_DIR].filter((root): root is string => !!root);
  const inside = roots.some(root => {
    const rel = relative(resolve(root), resolve(path));
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  });
  if (!inside && confirm !== plan.digest) {
    throw new PortRefusedError(`${path} is outside ${roots.join(' or ')}: a real database. Writing it needs Sean's go; then pass --confirm-real ${plan.digest}`);
  }
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
function evidence(args: Args, plan: PortPlan, action: string, result: unknown): string | null {
  const dir = one(args, 'evidence', false);
  if (!dir) return null;
  const path = join(dir, `${plan.project.name}-${plan.project.uuid.slice(0, 8)}.${action}.${stamp()}.json`);
  writeCreateOnly(path, `${JSON.stringify({ action, plan: plan.digest, project: plan.project, at: new Date().toISOString(), result }, null, 1)}\n`);
  return path;
}

async function updateFn() {
  const { updateEntry } = await import('../write/tools.js');
  return (db: any, input: any, provider: null, session: any) => updateEntry(db, input, provider, session) as any;
}

export async function runServedModelPortCli(argv: string[], out: (line: string) => void = console.log): Promise<number> {
  const args = parseArgs(argv);
  switch (args.command) {
    case 'help': out(SERVED_MODEL_PORT_HELP); return 0;
    case 'copies': {
      const dir = one(args, 'out');
      const run = makeCopies(one(args, 'registry'), dir, out);
      writeCreateOnly(join(dir, 'run.json'), `${JSON.stringify(run, null, 1)}\n`);
      return 0;
    }
    case 'timeline': {
      const timeline = buildTimeline({ repo: one(args, 'repo'), v1Rev: one(args, 'v1-rev'), v2Rev: one(args, 'v2-rev') });
      writeCreateOnly(one(args, 'out'), `${JSON.stringify(timeline, null, 1)}\n`);
      out(JSON.stringify({ v1: timeline.v1, v2: timeline.v2, agents: Object.keys(timeline.timeline).length, routes: timeline.routes }));
      return 0;
    }
    case 'extract': {
      const manifest = extractProjection(readJson<RunManifest>(one(args, 'run')), one(args, 'host'), one(args, 'out'));
      out(JSON.stringify({ sessions: manifest.sessions, tuples: manifest.tuples, bytes: manifest.bytes, sha256: manifest.sha256,
        verify: manifest.verify, seconds: manifest.seconds }));
      return 0;
    }
    case 'plan': {
      const run = readJson<RunManifest>(one(args, 'run'));
      const projectionDir = one(args, 'projection');
      const projection = loadProjection(join(projectionDir, 'projection.jsonl'), join(projectionDir, 'projection-manifest.json'));
      const timelinePath = one(args, 'timeline');
      const timelineText = readFileSync(timelinePath, 'utf8');
      const timeline = { data: JSON.parse(timelineText) as ConfigTimeline, sha256: sha256(timelineText) };
      const applyTo = one(args, 'apply-to');
      if (applyTo !== 'copy' && applyTo !== 'source') throw new PortRefusedError('--apply-to must be copy or source');
      const only = new Set(args.flags.get('project') ?? []);
      const dir = one(args, 'out');
      mkdirSync(dir, { recursive: true });
      for (const project of run.projects) {
        if (!project.db || (only.size && !only.has(project.uuid))) continue;
        const connection = openExistingDatabaseReadOnlyForVerification({ path: project.db, kind: 'project' });
        let plan: PortPlan;
        try {
          plan = buildPlan({ db: connection.db, plannedOn: project.db, applyTo: applyTo === 'copy' ? project.db : project.source,
            project: { uuid: project.uuid, name: project.name }, projection, timeline });
        } finally { closeExactSnapshotConnection(connection); }
        const path = join(dir, `${project.name}-${project.uuid.slice(0, 8)}.plan.${stamp()}.json`);
        writeCreateOnly(path, `${JSON.stringify(plan)}\n`);
        out(JSON.stringify({ project: project.name, uuid: project.uuid, status: plan.status, digest: plan.digest, plan: path,
          counts: plan.counts, ...(plan.reason ? { reason: plan.reason } : {}) }));
      }
      return 0;
    }
    case 'apply': case 'verify': case 'compensate': case 'regroup': {
      const plan = readPlan(one(args, 'plan'));
      const path = plan.database.apply_to;
      if (args.command === 'verify' || (args.command === 'regroup' && args.switches.has('verify'))) {
        const connection = openExistingDatabaseReadOnlyForVerification({ path, kind: 'project' });
        try {
          const result = args.command === 'verify' ? verifyPlan(connection.db, plan) : verifyRegroup(connection.db, plan);
          const file = evidence(args, plan, args.command === 'verify' ? 'verify' : 'regroup-verify', result);
          out(JSON.stringify({ project: plan.project.name, result, evidence: file }));
          // Success only when every predicate holds (audit M2, M3); the result keeps the failed checks as evidence.
          return result.ok ? 0 : 1;
        } finally { closeExactSnapshotConnection(connection); }
      }
      assertWritable(path, plan, one(args, 'confirm-real', false));
      const connection = openExistingDatabaseForExactSnapshot({ path, kind: 'project' });
      try {
        if (args.command === 'apply') {
          const result = applyPlan(connection.db, plan);
          out(JSON.stringify({ project: plan.project.name, result, evidence: evidence(args, plan, 'apply', result) }));
          return result.after === 'APPLIED' ? 0 : 1;
        }
        if (args.command === 'compensate') {
          const result = compensatePlan(connection.db, plan, one(args, 'authorize'));
          out(JSON.stringify({ project: plan.project.name, result, evidence: evidence(args, plan, 'compensate', result) }));
          return 0;
        }
        const session = { session_id: one(args, 'session'), agent_name: one(args, 'actor') };
        const update = await updateFn();
        if (args.switches.has('apply') === args.switches.has('inverse')) throw new PortRefusedError('regroup needs exactly one of --apply, --verify, --inverse');
        const result = args.switches.has('apply') ? await applyRegroup(connection.db, plan, update, session)
          : await inverseRegroup(connection.db, plan, update, session);
        const action = args.switches.has('apply') ? 'regroup-apply' : 'regroup-inverse';
        out(JSON.stringify({ project: plan.project.name, result, evidence: evidence(args, plan, action, result) }));
        return 0;
      } finally {
        try { closeExactSnapshotConnection(connection); }
        catch (error) {
          // updateEntry prepares through Database.query(), whose statement cache only a deferred close releases. Each of its
          // writes committed or rolled back inside updateEntry, so the handle is released without the exact-snapshot proof.
          if (!/database is locked/i.test(String(error))) throw error;
          connection.db.close(false);
        }
      }
    }
    default: throw new PortRefusedError(`unknown command ${args.command}\n${SERVED_MODEL_PORT_HELP}`);
  }
}

if (import.meta.main) {
  runServedModelPortCli(process.argv.slice(2)).then(code => process.exit(code), error => {
    console.error(error instanceof PortRefusedError ? `REFUSED: ${error.message}` : error);
    process.exit(2);
  });
}
