/**
 * Author: Partner-Opus 2026-11-20T22:20-06:00 — release item C: say why a "no models installed" premise fails.
 *
 * Two v2 setup tests assume this process sees no embedding model files. The model probe reads the
 * run's shared cache (`XDG_CACHE_HOME/sams/models`), which earlier files can fill: a supplied public
 * model copy stages its CPU files there, and before release item C two tests downloaded the model
 * into it. `useEmptyModelsRoot` points this process's model root (`SAMS_MODELS_ROOT`) at an empty
 * owned folder for one test. `requireModelsAbsent` then checks the premise with the production
 * decision itself (`configuredModelAbsence`) and, when it does not hold, fails with this report:
 * which roots the process resolves, what each closure file's stat says, whether a spy replaces the
 * probe, and which realm-global broker/health slots an earlier file has populated.
 */
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import * as production from '../../src/embedding/broker/production.js';
import { resolveModelsRoot } from '../../src/embedding/broker/constants.js';
import { configuredModelAbsence } from '../../src/host/v2/model-availability.js';
import type { SamsConfig } from '../../src/plugin/config.js';
import { createIsolatedTestDir } from './isolation-paths.js';

const REALM_SLOTS = ['dtd.sams.embedding-broker', 'dtd.sams.embedding-health.v1',
  'dtd.sams.embedding-realm-guard.v1', 'dtd.sams.single-flight-registry'];

function listing(root: string, depth: number, out: string[] = [], prefix = ''): string[] {
  if (depth === 0 || out.length >= 40) return out;
  let names: fs.Dirent[];
  try { names = fs.readdirSync(join(root, prefix), { withFileTypes: true }); } catch { return out; }
  for (const entry of names) {
    if (out.length >= 40) break;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push(entry.isDirectory() ? `${relative}/` : relative);
    if (entry.isDirectory()) listing(root, depth - 1, out, relative);
  }
  return out;
}

/** What the model-absence decision sees in this process. Diagnostic only; it changes nothing. */
export function modelAbsencePremise(config: SamsConfig): Record<string, unknown> {
  const realm = globalThis as unknown as Record<symbol, unknown>;
  const report: Record<string, unknown> = {
    provider: config.embedding_broker_execution_provider, brokerEnabled: config.embedding_broker_enabled,
    SAMS_MODELS_ROOT: process.env.SAMS_MODELS_ROOT ?? null, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null,
    SAMS_BROKER_JOIN_ONLY: process.env.SAMS_BROKER_JOIN_ONLY ?? null,
    statSyncMocked: 'mock' in (fs.statSync as object),
    artifactsMocked: 'mock' in (production.expectedModelArtifacts as object),
    realmSlots: REALM_SLOTS.filter(name => realm[Symbol.for(name)] !== undefined),
  };
  let modelsRoot: string | null = null;
  try { modelsRoot = resolveModelsRoot(); report.modelsRoot = modelsRoot; }
  catch (error) { report.modelsRoot = `invalid: ${(error as Error).message}`; }
  if (modelsRoot) report.modelsRootContents = listing(modelsRoot, 4);
  const artifacts = production.expectedModelArtifacts(config.embedding_broker_execution_provider);
  if (!artifacts) return { ...report, artifacts: null };
  report.files = Object.fromEntries(artifacts.files.map(file => {
    const expected = join(artifacts.base, file);
    for (let path = expected; ; path = dirname(path)) {
      try {
        const stat = fs.statSync(path);
        if (path === expected) return [file, stat.isFile() ? `file, ${stat.size} bytes` : 'present but not a file'];
        return [file, `missing; nearest existing ancestor is a ${stat.isDirectory() ? 'directory' : 'NON-directory'}: ${path}`];
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') return [file, `stat ${code} at ${path}`];
        if (dirname(path) === path) return [file, 'no ancestor exists'];
      }
    }
  }));
  return report;
}

/** Point this process's model root at an empty owned folder; call the returned function to restore it. */
export function useEmptyModelsRoot(): () => void {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'SAMS_MODELS_ROOT'), previous = process.env.SAMS_MODELS_ROOT;
  process.env.SAMS_MODELS_ROOT = createIsolatedTestDir('no-models-');
  return () => { if (had) process.env.SAMS_MODELS_ROOT = previous; else delete process.env.SAMS_MODELS_ROOT; };
}

/** Throw with the report unless the production decision says the model files are missing, and, when
 *  `missing` is given, exactly those. Other "no model work" outcomes (an invalid root, in-process mode,
 *  an invalid join-only setting) do not satisfy it. */
export function requireModelsAbsent(config: SamsConfig, testName: string, missing?: readonly string[]): void {
  const decision = configuredModelAbsence(config), seen = decision.provider?.localUnavailable;
  const found = seen && 'detail' in seen && seen.detail === 'model_artifacts_missing' ? seen.missing_artifacts : null;
  if (!decision.modelWork && found && (!missing || JSON.stringify(found) === JSON.stringify(missing))) return;
  const outcome = decision.modelWork ? 'model work' : found ? { missing_artifacts: found } : seen ?? decision.provider?.startRefusal ?? null;
  throw new Error(`${testName}: premise failed, this process does not see the embedding model files as missing`
    + `${missing ? ` (expected missing: ${missing.join(', ')})` : ''}; the decision was ${JSON.stringify(outcome)}: `
    + JSON.stringify(modelAbsencePremise(config)));
}
