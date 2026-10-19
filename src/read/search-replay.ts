/** CP-stm-081 C1: supported read-only call-time projection. Never invoked by a production call. */
import type { Database } from 'bun:sqlite';
import { CONFIDENCE_CONTRADICTION_FACTOR } from '../constants.js';
import { mergeReplacementIds } from './search-successor.js';

interface ReplayRow {
  id: number;
  entry_id: string;
  confidence: number;
  epistemic_status: string;
  invalid_at: string | null;
  created_at: string;
  modified_at: string;
  type: string;
  section: string | null;
  tags: string | null;
  triggers: string | null;
  subject_type: string | null;
  subject_id: string | null;
  actor_type: string;
  actor_id: string | null;
}
interface HistoryRow {
  id: number;
  state_entry_id: number;
  field_changed: string;
  old_value: string | null;
  new_value: string;
  created_at: string;
}
// Intersection of governed writers' journals and search's causal reads. Ordinary updates
// journal title/content too (the latest-index residual); maintenance journals actor_id.
export const SEARCH_PROJECTED_FIELDS = ['confidence', 'epistemic_status', 'type', 'section', 'tags', 'triggers', 'subject_type', 'subject_id', 'actor_id'] as const;
// actor_id is not in the ordinary update writer's JSON-null codec: maintenance records its
// old SQL NULL as SQL NULL, and a literal actor string 'null' must remain text.
const NULLABLE_PROJECTED_FIELDS = new Set(['section', 'tags', 'triggers', 'subject_type', 'subject_id']);
export interface SearchProjection extends Omit<ReplayRow, 'confidence' | 'epistemic_status' | 'type'> {
  confidence: number | null;
  epistemic_status: string | null;
  type: string | null;
  uncertain_status: boolean;
  uncertain_confidence: boolean;
  uncertain_existence: boolean;
  uncertain_validity: boolean;
  rules: number[];
}
export interface SearchReconstructionTrace {
  entries_created_by_as_of: number;
  rule_counts: { rule1: number; rule2: number; rule3: number; rule4: number; same_second_created: number; same_second_invalidated: number };
  rule3_history_changes: number;
  uncertain_entries: Array<{ entry_id: string; status: boolean; confidence: boolean; existence: boolean; validity: boolean }>;
  reconstruction_limited: boolean;
  reconstruction_limited_entry_ids: string[];
  expected_entry_ids_unresolved: string[];
  content_changed_after_as_of_count: number;
  content_changed_after_as_of_entry_ids: string[];
  keyword_index_changed_after_as_of_count: number;
  keyword_index_changed_after_as_of_entry_ids: string[];
  modified_at_source: 'stored';
  importance_history_source: 'snapshot';
}
export interface SearchReplay {
  asOf: string;
  /** Exact caller spelling, including milliseconds; asOf above is the stored-second SQL bound. */
  requestedAsOf: string;
  projections: Map<number, SearchProjection>;
  byEntryId: Map<string, SearchProjection>;
  expectedEntryIds: Set<string>;
  /** Hook-only relation and bindings for the importance CTE's projected field reads. */
  stateSource: string;
  stateSourceParams: Record<string, string>;
  contentChanged: Set<string>;
  keywordIndexChanged: Set<string>;
  trace: SearchReconstructionTrace;
}

/** History is reversed by timestamp and then journal ID (same-second writes remain ordered). */
export function buildSearchReplay(db: Database, asOf: string, requestedAsOf = asOf, expectedEntryIds: readonly string[] = []): SearchReplay {
  const rows = db.query<ReplayRow, [string]>(
    'SELECT * FROM state_entries WHERE created_at <= ? ORDER BY id',
  ).all(asOf);
  const histories = db.query<HistoryRow, [string]>(`
    SELECT id, state_entry_id, field_changed, old_value, new_value, created_at FROM state_history
    WHERE created_at > ? AND field_changed IN (${[...SEARCH_PROJECTED_FIELDS, 'content', 'title'].map(field => `'${field}'`).join(', ')})
    ORDER BY created_at DESC, id DESC
  `).all(asOf);
  const historyById = new Map<number, HistoryRow[]>();
  for (const history of histories) {
    const list = historyById.get(history.state_entry_id) ?? [];
    list.push(history);
    historyById.set(history.state_entry_id, list);
  }
  const projections = new Map<number, SearchProjection>();
  const contentChanged = new Set<string>();
  const keywordIndexChanged = new Set<string>();
  const trace: SearchReconstructionTrace = {
    entries_created_by_as_of: rows.length,
    rule_counts: { rule1: 0, rule2: 0, rule3: 0, rule4: 0, same_second_created: 0, same_second_invalidated: 0 }, rule3_history_changes: 0,
    uncertain_entries: [], reconstruction_limited: false, reconstruction_limited_entry_ids: [],
    expected_entry_ids_unresolved: [],
    content_changed_after_as_of_count: 0, content_changed_after_as_of_entry_ids: [],
    keyword_index_changed_after_as_of_count: 0, keyword_index_changed_after_as_of_entry_ids: [],
    modified_at_source: 'stored', importance_history_source: 'snapshot',
  };
  // Evaluation replay may use the same short-lived remote leases as ordinary search.
  const successor = db.query<{ id: number }, [number]>(
    'SELECT id FROM state_entries WHERE supersedes_id = ?',
  );
  for (const row of rows) {
    const history = historyById.get(row.id) ?? [];
    const projection: SearchProjection = {
      ...row, uncertain_status: false, uncertain_confidence: false,
      uncertain_existence: row.created_at === asOf, uncertain_validity: row.invalid_at === asOf, rules: [],
    };
    if (row.invalid_at !== null && row.invalid_at > asOf) {
      // Both writer marks are required. Updates also journal a status of superseded, but cannot
      // update an invalidated row; the supersession journal is at/after its invalidation time.
      const supersession = history.find(h => h.field_changed === 'epistemic_status'
        && h.new_value === 'superseded' && h.created_at >= row.invalid_at!);
      if (supersession && successor.all(row.id).length > 0) {
        projection.epistemic_status = supersession.old_value;
        projection.confidence = Math.min(1, row.confidence / CONFIDENCE_CONTRADICTION_FACTOR);
        projection.rules.push(1); trace.rule_counts.rule1++;
      } else if (supersession && mergeReplacementIds(db, row.id).length > 0) {
        // CP-stm-091 C8: journaled retirement. A merge by a CP-stm-091 build journals the source's status
        // row; restore status from it exactly. Merge never changes a source's confidence, so the stored value stands.
        projection.epistemic_status = supersession.old_value;
        projection.rules.push(1); trace.rule_counts.rule1++;
      } else if (!supersession && mergeReplacementIds(db, row.id).length > 0) {
        projection.epistemic_status = 'asserted';
        projection.uncertain_status = true;
        projection.rules.push(2); trace.rule_counts.rule2++;
      } else {
        projection.uncertain_status = true;
        projection.uncertain_confidence = true;
        projection.rules.push(4); trace.rule_counts.rule4++;
      }
    }
    let reversed = 0;
    for (const h of history) {
      if (['content', 'title', 'section', 'tags', 'triggers'].includes(h.field_changed)) keywordIndexChanged.add(row.entry_id);
      if (h.field_changed === 'content') { contentChanged.add(row.entry_id); continue; }
      if (h.field_changed === 'title') continue;
      // Existence, not truthiness/COALESCE: a journalled SQL NULL IS the old value. Newest-first
      // reversal leaves the first later journal's old value, even through same-second updates.
      // updateEntry serializes a nullable SQL NULL with JSON.stringify(null), producing TEXT
      // 'null'. Decode its codec as well as defensive SQL NULL. A literal section/subject
      // string 'null' is not distinguishable in that old codec; none was observed in the
      // three CP081 corpora (phase1/raw/journal-census.json). This is a stated residual, not
      // an invented latest-value fallback or an additional uncertainty mechanism.
      const old = h.old_value === 'null' && NULLABLE_PROJECTED_FIELDS.has(h.field_changed) ? null : h.old_value;
      if (h.field_changed === 'confidence') projection.confidence = old === null ? null : Number(old);
      else (projection as unknown as Record<string, unknown>)[h.field_changed] = old;
      // A recorded old value establishes this field before the invalidating writer. Counts
      // retain the initial rule classification, but uncertainty describes what remains unknown.
      if (h.field_changed === 'epistemic_status') projection.uncertain_status = false;
      if (h.field_changed === 'confidence') projection.uncertain_confidence = false;
      reversed++;
    }
    if (reversed) {
      projection.rules.push(3); trace.rule_counts.rule3++;
      trace.rule3_history_changes += reversed;
    }
    if (projection.uncertain_existence) { projection.rules.push(5); trace.rule_counts.same_second_created++; }
    if (projection.uncertain_validity) { projection.rules.push(6); trace.rule_counts.same_second_invalidated++; }
    if (projection.uncertain_status || projection.uncertain_confidence || projection.uncertain_existence || projection.uncertain_validity) {
      trace.uncertain_entries.push({ entry_id: row.entry_id, status: projection.uncertain_status, confidence: projection.uncertain_confidence,
        existence: projection.uncertain_existence, validity: projection.uncertain_validity });
    }
    projections.set(row.id, projection);
  }
  const byEntryId = new Map([...projections.values()].map(p => [p.entry_id, p]));
  // Project only supported fields in an in-memory JSON relation. No temp table, pragma write,
  // schema change or latest-value fallback is needed, including for nullable old fields.
  const values = Object.fromEntries([...projections].map(([id, p]) =>
    [id, Object.fromEntries(SEARCH_PROJECTED_FIELDS.map(field => [field, p[field]]))]));
  const fields = new Set<string>(SEARCH_PROJECTED_FIELDS);
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(state_entries)').all();
  const select = columns.map(({ name }) => {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    return fields.has(name) ? `json_extract(projected.value, '$.${name}') AS ${quoted}` : `stored.${quoted}`;
  }).join(', ');
  const stateSource = `(SELECT ${select} FROM state_entries stored
    JOIN json_each($search_projection_fields) projected ON CAST(projected.key AS INTEGER) = stored.id)`;
  return { asOf, requestedAsOf, projections, byEntryId, contentChanged, keywordIndexChanged, trace, expectedEntryIds: new Set(expectedEntryIds),
    stateSource, stateSourceParams: { $search_projection_fields: JSON.stringify(values) } };
}
