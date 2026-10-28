/** CP-stm-113: readonly, after-output regime metadata. It is not a new search trace or an eligibility decision. */
import type { Database } from 'bun:sqlite';
import { version } from '../../package.json';
import { SEARCH_RANKING_FAMILY } from '../constants.js';
import { openRegisteredReadDb, resolveRegisteredReadProject } from '../core/federation.js';
import { readFileSourceReceipt } from '../files/source-state.js';
import type { FileSearchOutput } from '../types.js';
import { observationErrorCode } from './search-observations.js';

/** No cached statements on a short-lived remote connection (Bun close-time cache bound). */
function rows(db: Database, sql: string): Record<string, unknown>[] {
  const stmt = db.prepare(sql);
  try { return stmt.all() as Record<string, unknown>[]; } finally { stmt.finalize(); }
}

function projectRegime(db: Database): Record<string, unknown> {
  let embedding: Record<string, unknown>;
  try {
    embedding = {
      declaration: rows(db, `SELECT t.space_id,t.legacy_label,s.kind,s.model_id,s.weights_file,s.model_manifest,
        s.tokenizer_manifest,s.dimensions,s.text_preparation FROM vector_table_spaces t
        LEFT JOIN vector_spaces s ON s.space_id=t.space_id WHERE t.vec_table='vec_project_files'`)[0] ?? null,
      provisional: rows(db, `SELECT legacy_space_id,label FROM vector_legacy_provisional
        WHERE vec_table='vec_project_files' ORDER BY legacy_space_id`),
      verdicts: rows(db, `SELECT legacy_space_id,space_id,verdict FROM vector_legacy_verdicts
        WHERE vec_table='vec_project_files' ORDER BY legacy_space_id,space_id`),
    };
  } catch (error) { embedding = { unknown: observationErrorCode(error) }; }
  let layout: Record<string, unknown> | null;
  try {
    const receipt = readFileSourceReceipt(db);
    layout = receipt ? { layout_version: receipt.layout_version, layout_generation: receipt.layout_generation,
      scope_generation: receipt.scope_generation, policy_fingerprint: receipt.policy_fingerprint } : null;
  } catch (error) { layout = { unknown: observationErrorCode(error) }; }
  return { embedding, layout };
}

export function fileSearchRegime(db: Database, federationDb: Database | null | undefined,
  ownerUuid: string, result: FileSearchOutput | null): Record<string, unknown> {
  const own = rows(db, "SELECT value FROM project_meta WHERE key IN ('project_uuid','project_id','project_name')")
    .map(row => row.value);
  const targets = result?.sources?.searched.map(project => project.project_id) ?? [ownerUuid];
  const projects = [...new Set(targets)].sort().map(project_id => {
    let remote: Database | undefined;
    try {
      const home = project_id === ownerUuid || own.includes(project_id);
      const source = home ? db : (remote = openRegisteredReadDb(resolveRegisteredReadProject(federationDb ?? null, project_id)));
      return { project_id, ...projectRegime(source) };
    } catch (error) { return { project_id, unknown: observationErrorCode(error) }; }
    finally { remote?.close(); }
  });
  return { plugin_version: version, ranking_family: SEARCH_RANKING_FAMILY, sampled: 'after_output', projects };
}
