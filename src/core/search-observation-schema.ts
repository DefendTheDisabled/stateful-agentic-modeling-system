/**
 * CP-stm-087 A2: single home of the search/fetch observation DDL (migration 14; production design §3, BD7).
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T17:55-05:00
 *
 * Observations are UNIQUE historical facts (what a search produced; what a fetch requested and returned), retained
 * indefinitely with a review point at 1 GB of logical payload. They record production and inspection, never use or
 * cause. No source/session foreign key or cascade. search_fetch_routes is a derived, read-only view of every
 * earlier recorded main listing in the same KNOWN root that contained a fetched identity; it proves neither use
 * nor a unique route. NULL roots are never joined.
 */
import type { Database } from 'bun:sqlite';

/**
 * Payload version written in each event's own `payload_version` column, which is authoritative per event.
 * 1: CP-stm-087 A2. 2 (CP-stm-099): search events add the effective offset, absolute ranks (offset + position),
 * each row's displayed form and bytes, the returned `next_offset`, the presentation facts and the pre-drawn
 * observation ID returned as `search_ref`; fetch events add `output_part` and positional `in_part`; both store
 * `host_call_id` when the host supplies it. The meta singleton's `payload_version` is written once, at table creation
 * (INSERT OR IGNORE below), and keeps meaning "version at creation"; no historical payload is migrated.
 * 3 (CP-stm-114, JSON payload only; no DDL): search events add `regime` (the regime the search selected for the call:
 * 'owl' | 'owl-words' | 'b2c-nomic' | 'b2c-words'; absent on the metadata, entry-ID and inactive-type routes, which never
 * reach the ranker), `owl` { exact, lane { size,
 * selected, delivered, omitted, rows[] } } for the OWL regimes, and `owl_window` / `passage_span` / `passage_partial` on
 * ranked `page` rows. Holder-lane rows are recorded only in `owl.lane.rows`, with their own `lane_rank` and `span` and a
 * `delivered` flag read from the rendered output; they are never in `page`, so `search_fetch_routes` (which joins `$.page`
 * and exposes its `rank` as the main-list position) cannot attribute a lane row to a main-list rank. Fetch events are
 * unchanged by version 3. A reader treats version >= 2 as the CP-stm-099 shape and reads the version-3 keys when present;
 * every version-2 key keeps its meaning.
 * 4 (CP-stm-120, JSON payload only; no DDL; additive): search events add `timing` { query_vector_ms, rank_ms, present_ms },
 * `presentation.displaced_for_lane` (OWL regimes: ranked rows stepped down to make room for lane rows) and the same marker
 * (`displaced_for_lane: true`) on each such `page` row, `form` ('span' | 'excerpt') on delivered `owl.lane.rows`, and
 * `owl_corpus` { state ('cold' | 'rebuilt' | 'trusted' | 'revalidated'), new_handle, rows_built, est_mib, evicted } on a
 * target whose ranking pass used OWL's retained corpus ({ state: 'uncached' } when retention is off). `timing` is null
 * when ranking threw and absent when the caller did not measure. Every version-3 key keeps its meaning; a version-3 reader reads version 4.
 * From version 4 an OWL page may show a lane row's span as an excerpt and step down its lowest ranked rows for it.
 * 5 (CP-stm-125, JSON payload only; no DDL; additive): on a cross-project OWL call each target that ran OWL's phase 1 adds
 * `owl_corpus_phase1`, phase 1's corpus use in `owl_corpus`'s five-key form ({ state: 'uncached' } when phase 1 built its
 * row models without the corpus). Phase 1 runs first: a cold, rebuilt or revalidated corpus shows there, and the ranking
 * pass's `owl_corpus` then usually reads 'trusted'. `owl_corpus` keeps its meaning (the ranking pass). In version 4 the
 * phase-1 key is never written, so its absence there says nothing; from version 5 absence means phase 1 built no row
 * models for the target (a local call, a pass without a query vector, or a failed pass). Every version-4 key keeps its
 * meaning; a reader of version-4 keys reads version 5 unless it requires the version to be exactly 4.
 * 6 (CP-stm-132 minimum Part A, JSON payload only; no DDL; additive): a ranked call whose two or more homes did not share one
 * qualified OWL space (some home's space metadata could not be read, or some readable home was active in a qualified space
 * another was not) carries `regime_reason` { reason: 'scope_space_mixed' } and `scope_space` { space, set_by, off_space,
 * unreadable }: `space` the qualified space the most readable homes were active in (null when none was; a tie goes to the
 * lower space ID), `set_by` the project IDs active in it, `off_space` [{ project_id, space }] the readable homes active
 * elsewhere (space: their active space ID, null when none is recorded), `unreadable` [{ project_id, reason }] the homes
 * whose space metadata could not be read (the reason codes of `space_metadata_unavailable`). The regime is unchanged:
 * such a call takes 'b2c-nomic' or 'b2c-words' as before, and each target keeps its own `regime_reason` (a nomic query miss
 * included), so on these calls the call-level reason no longer repeats a target's. A scope of homes that were all readable
 * with none in a qualified space (pre-model nomic) is not mixed and carries neither key. Every version-5 key keeps its meaning.
 */
export const SEARCH_OBSERVATION_PAYLOAD_VERSION = 6;
export const SEARCH_OBSERVATION_SIZE_ESTIMATE = 'design §3: 4–8 KiB/search at N≈8, excluding fetch, SQLite page/index overhead and backup copies';

const DDL = [
  `CREATE TABLE IF NOT EXISTS search_observations (
    event_seq            INTEGER PRIMARY KEY AUTOINCREMENT,
    observation_id       TEXT    NOT NULL UNIQUE,
    kind                 TEXT    NOT NULL CHECK (kind IN ('search', 'fetch')),
    owner_project_uuid   TEXT    NOT NULL,
    executor_session_id  TEXT,
    executor_message_id  TEXT,
    observed_agent_id    TEXT,
    observed_agent_role  TEXT,
    host_call_id         TEXT,
    root_session_id      TEXT,
    root_evidence_json   TEXT    NOT NULL CHECK (json_valid(root_evidence_json)),
    started_at_ms        INTEGER NOT NULL,
    produced_at_ms       INTEGER,
    payload_version      INTEGER NOT NULL,
    payload_json         TEXT    NOT NULL CHECK (json_valid(payload_json)),
    stored_payload_bytes INTEGER NOT NULL CHECK (stored_payload_bytes >= 0)
) STRICT`,
  'CREATE INDEX IF NOT EXISTS search_observations_root_seq ON search_observations(root_session_id, event_seq)',
  `CREATE TABLE IF NOT EXISTS search_observation_meta (
    id               INTEGER PRIMARY KEY CHECK (id = 1),
    events           INTEGER NOT NULL DEFAULT 0 CHECK (events >= 0),
    searches         INTEGER NOT NULL DEFAULT 0 CHECK (searches >= 0),
    fetches          INTEGER NOT NULL DEFAULT 0 CHECK (fetches >= 0),
    payload_bytes    INTEGER NOT NULL DEFAULT 0 CHECK (payload_bytes >= 0),
    payload_version  INTEGER NOT NULL,
    size_estimate    TEXT    NOT NULL
) STRICT`,
  `CREATE VIEW IF NOT EXISTS search_fetch_routes AS
SELECT f.event_seq AS fetch_seq, f.observation_id AS fetch_observation_id, f.root_session_id AS root_session_id,
       CAST(r.key AS INTEGER) AS request_position, json_extract(r.value, '$.canonical_id') AS entry_id,
       s.event_seq AS search_seq, s.observation_id AS search_observation_id,
       json_extract(p.value, '$.target') AS search_target, json_extract(p.value, '$.rank') AS search_rank
FROM search_observations f
JOIN json_each(f.payload_json, '$.requested') r
JOIN search_observations s
  ON s.kind = 'search' AND s.root_session_id = f.root_session_id
 AND s.event_seq <= json_extract(f.payload_json, '$.watermark_event_seq')
JOIN json_each(s.payload_json, '$.page') p
  ON json_extract(p.value, '$.canonical_id') = json_extract(r.value, '$.canonical_id')
WHERE f.kind = 'fetch' AND f.root_session_id IS NOT NULL AND json_extract(r.value, '$.canonical_id') IS NOT NULL`,
] as const;

/** Create-only (migration 14 and fresh databases). Writes only the meta singleton's initial row. */
export function applySearchObservationSchema(db: Database): void {
  for (const ddl of DDL) db.exec(ddl);
  db.query(`INSERT OR IGNORE INTO search_observation_meta (id, payload_version, size_estimate) VALUES (1, ?, ?)`)
    .run(SEARCH_OBSERVATION_PAYLOAD_VERSION, SEARCH_OBSERVATION_SIZE_ESTIMATE);
}

export const SEARCH_OBSERVATION_TABLES = ['search_observations', 'search_observation_meta'] as const;
