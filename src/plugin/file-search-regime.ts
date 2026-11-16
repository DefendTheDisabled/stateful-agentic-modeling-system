/** CP-stm-113: readonly, after-output regime metadata. It is not a new search trace or an eligibility decision. */
import type { Database } from 'bun:sqlite';
import { SAMS_PACKAGE_VERSION, SEARCH_RANKING_FAMILY } from '../constants.js';
import { openRegisteredReadDb, resolveRegisteredReadProject } from '../core/federation.js';
import { readFileSourceReceipt } from '../files/source-state.js';
import type { FileRequestSpace } from '../files/search.js';
import { consumerActiveIn8B, consumerReadTable } from '../embedding/space-readers.js';
import type { FileSearchOutput } from '../types.js';
import { observationErrorCode } from './search-observations.js';

/** No cached statements on a short-lived remote connection (Bun close-time cache bound). */
function rows(db: Database, sql: string): Record<string, unknown>[] {
  const stmt = db.prepare(sql);
  try { return stmt.all() as Record<string, unknown>[]; } finally { stmt.finalize(); }
}

/** CP-stm-108 (session 3, ISC 14122): in a home whose files consumer is active in the 8B, the family the request's space
 * maps to there; null when no family was read (the call fell to words, or this home keeps none: space_not_kept).
 * Absent for unswitched homes, whose record is unchanged. */
function readFamily(db: Database, request: FileRequestSpace | undefined): Record<string, unknown> {
  if (!request) return {};
  try {
    if (!consumerActiveIn8B(db, 'files')) return {};
    const family = request.fallback?.to === 'words' ? null : consumerReadTable(db, 'files', request.space)?.table ?? null;
    return { read: { space: request.space, family } };
  } catch (error) { return { read: { unknown: observationErrorCode(error) } }; }
}

/** CP-stm-125 F (payload version 2): `vec_project_files_space_records` is the table vec_project_files' CP-106 space
 * records (declaration, provisional labels, legacy verdicts); in a home whose files consumer is active in the 8B, the
 * retained nomic family. It records nothing about what the call searched: `request.space` is the request's selected query
 * space and, per home, `read` maps it to the family the home retains when sampled here, after output; whether a meaning
 * arm ran is told by `request.fallback` and the row's loss and source fields. Version 1 called the same object `embedding`. */
function projectRegime(db: Database, request?: FileRequestSpace): Record<string, unknown> {
  let records: Record<string, unknown>;
  try {
    records = {
      declaration: rows(db, `SELECT t.space_id,t.legacy_label,s.kind,s.model_id,s.weights_file,s.model_manifest,
        s.tokenizer_manifest,s.dimensions,s.text_preparation FROM vector_table_spaces t
        LEFT JOIN vector_spaces s ON s.space_id=t.space_id WHERE t.vec_table='vec_project_files'`)[0] ?? null,
      provisional: rows(db, `SELECT legacy_space_id,label FROM vector_legacy_provisional
        WHERE vec_table='vec_project_files' ORDER BY legacy_space_id`),
      verdicts: rows(db, `SELECT legacy_space_id,space_id,verdict FROM vector_legacy_verdicts
        WHERE vec_table='vec_project_files' ORDER BY legacy_space_id,space_id`),
    };
  } catch (error) { records = { unknown: observationErrorCode(error) }; }
  let layout: Record<string, unknown> | null;
  try {
    const receipt = readFileSourceReceipt(db);
    layout = receipt ? { layout_version: receipt.layout_version, layout_generation: receipt.layout_generation,
      scope_generation: receipt.scope_generation, policy_fingerprint: receipt.policy_fingerprint } : null;
  } catch (error) { layout = { unknown: observationErrorCode(error) }; }
  return { vec_project_files_space_records: records, layout, ...readFamily(db, request) };
}

export function fileSearchRegime(db: Database, federationDb: Database | null | undefined,
  ownerUuid: string, result: FileSearchOutput | null, request?: FileRequestSpace): Record<string, unknown> {
  const own = rows(db, "SELECT value FROM project_meta WHERE key IN ('project_uuid','project_id','project_name')")
    .map(row => row.value);
  const targets = result?.sources?.searched.map(project => project.project_id) ?? [ownerUuid];
  const projects = [...new Set(targets)].sort().map(project_id => {
    let remote: Database | undefined;
    try {
      const home = project_id === ownerUuid || own.includes(project_id);
      const source = home ? db : (remote = openRegisteredReadDb(resolveRegisteredReadProject(federationDb ?? null, project_id)));
      return { project_id, ...projectRegime(source, request) };
    } catch (error) { return { project_id, unknown: observationErrorCode(error) }; }
    finally { remote?.close(); }
  });
  // CP-stm-108: the call's query space and any 8B fallback, recorded when some searched home is switched to the 8B.
  // CP-stm-132 (payload 3): also when the request carries `off_space`, so a mixed scope is recorded whichever model set it.
  const switched = request && (projects.some(project => 'read' in project) || !!request.off_space?.length);
  return { plugin_version: SAMS_PACKAGE_VERSION, ranking_family: SEARCH_RANKING_FAMILY, sampled: 'after_output',
    ...(switched ? { request } : {}), projects };
}
