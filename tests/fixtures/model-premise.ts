/**
 * Author: Partner-Opus 2026-11-20T22:20-06:00 — release item C: say why a "no models installed" premise fails.
 *
 * Two v2 setup tests assume this process sees no embedding model files. In a full run both
 * have failed after an earlier file left something behind, and both pass alone. Before setup
 * they now check the premise with the production decision itself (`configuredModelAbsence`)
 * and, when it does not hold, fail with this report: which roots the process resolves, what
 * each closure file's stat says, whether a spy replaces the probe, and which realm-global
 * broker/health slots an earlier file has populated. A full run then names the cause.
 */
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import * as production from '../../src/embedding/broker/production.js';
import { resolveModelsRoot } from '../../src/embedding/broker/constants.js';
import { configuredModelAbsence } from '../../src/host/v2/model-availability.js';
import type { SamsConfig } from '../../src/plugin/config.js';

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

/** Throw with the report unless the production decision says the models are absent. */
export function requireModelsAbsent(config: SamsConfig, testName: string): void {
  if (!configuredModelAbsence(config).modelWork) return;
  throw new Error(`${testName}: premise failed, this process does not see the embedding models as absent `
    + `(an earlier test in the same run may have left state behind): ${JSON.stringify(modelAbsencePremise(config))}`);
}
