---
name: sams-schema
description: "SAMS DDL and SQL patterns. State-manager: load for `sams_sql` investigation, analysis, audit, or registry management."
---

# SAMS Schema Reference
Edited by: Principal-Opus 2026-11-16T23:47:29-06:00 — merge of CP-stm-128's `links` row in the state_entries column table (session 5's wording, ISC 19511) with file-search observation payload version 3 (CP-stm-132): `request` is also recorded for a mixed-space scope, with `off_space` (session 5, bd282f7d). Earlier history is in Git.

## Purpose

Quick-lookup reference for state-manager when using `sams_sql` to query or write to SAMS databases. Covers core table structure, `sams_sql` access modes, query patterns, and key parameters.

For full DDL: see SPEC Appendix A. For full parameter tables: see SPEC Appendix B.

---

## Core Tables — Project Database (`.state/sams.db`)

### `state_entries` — Primary State Store

| Column | Type | Notes |
|--------|------|-------|
| `id` | INTEGER PK | Internal rowid (vec0 join key) |
| `entry_id` | TEXT UNIQUE | Stored as `{project_uuid}:{seq}`; tools also accept `{project_name}:{seq}`; SQL does not translate the display form |
| `type` | TEXT | Active application values: `project_state`, `working_model`, `decision`, `constraint`, `agent_state`, `todo`, `observation`, `guide`. The physical CHECK also retains retired compatibility value `context_consolidated`; supported semantic interfaces quarantine it, and governed `sams_sql mode:'read'` is the diagnostic access path. |
| `content` | TEXT | Entry content (100-500 tokens optimal) |
| `title` | TEXT | Short title |
| `section` | TEXT | Organizational section |
| `confidence` | REAL | 0.0-1.0, default 0.8 |
| `confidence_source` | TEXT | `explicit`, `inferred`, `derived`, `bayesian` |
| `epistemic_status` | TEXT | `asserted` (default), `hypothesis`, `verified`, `disputed`, `eliminated`, `superseded` |
| `subject_type` | TEXT | What entry is ABOUT: `agent`, `tool`, `subsystem`, `concept`, `external_system` |
| `subject_id` | TEXT | Subject identifier — the agent, tool, subsystem, concept, or external system the entry is about (e.g., `'Associate-Opus'`, `'sams_search'`) |
| `foundational` | INTEGER | 0 or 1. Structurally critical state; eligible new/changed entries can reach the independent critical monitor. Breaks session-start ranking ties, not a similarity boost or an exemption from ARCHIVE exclusion. |
| `is_foundational` | — | Use `foundational` column name |
| `version` | INTEGER | Optimistic locking counter |
| `injection_priority` | TEXT | `ALWAYS_LOADED`, `SEARCH_AVAILABLE`, `ARCHIVE` |
| `tags` | TEXT | JSON array (participates in FTS5 search, 3.0× weight) |
| `triggers` | TEXT | JSON array (activation phrases, 4.0× weight) |
| `phase_context` | — | Phase matching uses `tags` and `section` against `project_meta.current_phase` |
| `storage_strength` | REAL | Legacy (cap 5.0): this build stops updating it automatically; older builds and `sams_sql` maintenance edits may still change it. Read by the internal `r0f` comparator and diagnostics |
| `retrieval_strength` | REAL | Legacy constant (inserted 1.0, not updated); a computed retrieval strength exists only in the `r0f` comparator |
| `access_utility_sum` | REAL | Legacy: this build stops updating it automatically; older builds may still change it |
| `negative_feedback_count` | INTEGER | Legacy count of ratings below 0.1: this build neither updates it nor uses it in scoring; older builds may still increment it. Ratings have no negative category |
| `content_hash` | TEXT | SHA-256 for AUDN fast-path dedup |
| `merge_generation` | INTEGER | Incremented each merge pass (warning at ≥3) |
| `preserve_until` | TEXT | ISO 8601 — excluded from merge until then |
| `valid_at` / `invalid_at` / `expired_at` | TEXT | Bi-temporal model. Current state: `invalid_at IS NULL` |
| `actor_type` | TEXT | `agent`, `user`, `icm`, `system` |
| `actor_id` | TEXT | Author identity |
| `created_session_index` | INTEGER | This project's session index at creation; a write from another project records this project's current count |
| `last_useful_accessed_session_index` | INTEGER | Session index of last useful access |
| `compact_summary` | TEXT | Stored representation for ranked-index/recent-change lines and yielded model entries; write it as State-Manager's Summaries guidance describes |
| `links` | TEXT | JSON array of the links the entry records, or NULL when it records none, so `links IS NOT NULL` selects the entries that hold links. Each element has `rel`, `kind` (`entry`, `file`, `citation`) and its target: for an entry, `project` (that project's ID) and `n`, so `project || ':' || n` is the target's `entry_id`; for a file, `path`; for a citation, `text`; `written` keeps an entry or file target as it was given. Whether a link is carried, and what a check of its target finds, are not stored: `sams_links` and `sams_get_state` work them out. Written only through the write tools' `links` and `links_change` |

### `state_history` — Write Audit Trail

| Column | Notes |
|--------|-------|
| `state_entry_id` | FK → state_entries(id) |
| `field_changed` | Which field was modified. From CP-stm-091 every write records every state field it changes, including the summary and metadata a content edit rewrites and the priority, confidence, status and validity fields set when an entry is superseded or merged. Bookkeeping columns (vectors, embedding status, hashes, token estimates, version, modified_at, counters) are not recorded except by `sams_sql` maintenance edits. Older builds, including windows still running them, can write incomplete history; completeness is per writing build, not the time a config is repointed. |
| `old_value` / `new_value` | Before/after values as text; NULL is the text `null`, except that maintenance edits record an old NULL as SQL NULL, and a literal `null` in a nullable text field cannot be told from NULL. An entry's first `content` row, with old value NULL, records its creation. All rows of one write share one `created_at`. |
| `change_reason` | Why the change was made |
| `actor_type` / `actor_id` / `session_id` | Attribution |
| `sequence_number` | Per-entry ordering. UNIQUE(state_entry_id, sequence_number) |

### `state_edges` — Graph Layer (schema defined, population deferred to Phase 2)

| Column | Notes |
|--------|-------|
| `source_id` / `target_id` | FK → state_nodes(id) |
| `edge_type` | `semantic`, `causal`, `temporal`, `entity`, `references`, `depends_on`, `contradicts`, `supports` |
| `is_dormant` | 0 or 1. Emergent edges use TTL-based dormancy; asserted edges follow entry lifecycle |
| `weight` | Default 1.0 |
| `valid_at` / `invalid_at` | Bi-temporal for asserted edges |

### `injection_log` — Injection Tracking

| Column | Notes |
|--------|-------|
| `session_id` | Which session |
| `state_entry_id` | FK → state_entries(id) |
| `content_hash` | For reintroduction detection |
| `injection_type` | 8 values: `initial`, `search_result`, `explicit_get`, `refresh`, `activation`, `mode3_retrieval`, `critical_monitor`, `reintroduction` |
| `notice_key` | TEXT (nullable). Key of the stored SAMS notice that carried this delivery |
| `carrier_message_id` | TEXT (nullable). For a tool retrieval, the assistant message whose tool call returned it |
| `observed_revision` | TEXT (nullable). Fingerprint of the entry's body text, epistemic status and validity as delivered; used for change notices |
| `carrier_saved` | INTEGER (nullable). For rows with a notice key or carrier: 1 while that carrier exists in the session's saved history, whether or not native compaction hides it |
| `still_in_context` | 1 = the session holds this delivery. For rows with a notice key or carrier, set by whether that carrier is among the saved messages OpenCode gives the model; other rows reset on compaction |
| `icm_transformation` | TEXT (nullable). Retired physical compatibility column; CHECK values `distilled`, `compressed`, `pruned`. Supported maintenance INSERT/UPDATE is prohibited; governed raw read remains diagnostic access. |

### `retrieval_feedback` — Agent Ratings

| Column | Notes |
|--------|-------|
| `state_entry_id` | FK → state_entries(id) |
| `session_id` | Which session |
| `retrieval_mode` | `search`, `context`, `activation`, `direct_get` |
| `rank_position` | Position in result set (for NDCG evaluation) |
| `useful_score` | 0.0-1.0 graduated rating |
| `feedback_reason` | Brief explanation (recommended for low scores) |
| `feedback_actor_type` / `feedback_actor_id` | Attribution |

### `session_agents` — Per-Session Agent Activity

| Column | Notes |
|--------|-------|
| `session_id` | FK → sessions(id) |
| `agent_id` | Agent identifier, stored exactly as supplied (e.g., `'associate-opus'`, `'partner-opus'`, `'partner-gpt'`) |
| `agent_role` | `principal`, `partner`, `associate`, `assistant`, `state-manager`, `acf-explorer` (nullable) |
| `task_type` | Free-text classification (e.g., `'technical_audit'`, `'structure_review'`) |
| `task_description` | Brief description of the assigned task |
| `quality_rating` | `exceptional`, `excellent`, `high`, `good-high`, `good`, `medium-high`, `medium`, `low` (nullable) |
| `notes` | Qualitative observations |
| `assessed_session_id` | The session where the assessed work was done (the Task's session); nullable |
| `model` | `providerID/modelID` that served the assessed agent there; NULL when unknown, mixed or never derived. Set by SAMS |
| `model_basis` | `named` (from `assessed_session_id`); `notes`, `tree`, `config` (the history port's inferences, strongest first); `mixed`; `unknown`; NULL when never derived. Set by SAMS |
| `model_evidence` | JSON: the derivation's inputs (`agent_id`, `session_id`, `assessed_session_id`, `created_at`), scope, as-of time, per-model counts, variants, reason. Set by SAMS |

Rows are written only by `sams_assessment` (and maintenance for recovery). A row counts as attributed to its model only while `model_evidence.inputs` still match its columns. v1 IDs count toward v2 roles: `principal-opus|gpt|fable` → `principal`; `partner-opus|gpt` → `partner`; `associate-opus|gpt|gemini|fable|kimi|glm|deep` → `associate`; `assistant-sonnet|flash` → `assistant`; other IDs stay themselves.

### `delegation_events` — Delegation Telemetry

| Column | Notes |
|--------|-------|
| `delegation_id` | TEXT UNIQUE — auto-generated UUID |
| `caller_agent_id` / `callee_agent_id` | Who delegated to whom |
| `task_type` | From tool parameters |
| `output_mode` | `unknown` (default), `a2a`, `relay_file`, `direct_edit`, `direct_tool`, `none` |
| `outcome_status` | `completed`, `partial`, `aborted`, `rejected`, `superseded`, `not_delegated` |
| `quality_score` / `quality_label` | Post-hoc enrichment (UPDATE via sams_sql) |
| `context_package_type` | `full_docs`, `snippets`, `relay_file`, `state_only`, `mixed` |
| `failure_cause` | Structured root-cause when not completed |

### `project_meta` — Project Identity and Runtime State

Key-value store for runtime **STATE only** — identity, counters, cursors, lifecycle, backup trackers. Required keys: `project_id`, `project_name`, `session_counter`, `entry_sequence`, `migration_status`, `embedding_model`, `embedding_dimensions`. Optional keys: `current_phase`, `wm_compact_summary_stale`, session/embedding cursors, backup trackers, the session-start fit record `start_fit` (JSON, one sample per observed start day; read it through `sams_status` `curation.start_fit`; state-manager item 11), the file-index source-readiness record `file_index_source_state` (JSON written by the file indexer; read it through `sams_status` `file_index`; not a manual switch, so do not hand-edit it with `sams_sql`; a value the indexer cannot read reports `source_state_invalid`), and the insert-once `migration_manifest` row used by a manifest-backed initial Markdown migration. **Config is NOT stored here (CP-050).** User-authored sams.json config (`hook_enabled`, `activation_mode`, `state_update_agents`, `sams_excluded_agents`, file patterns, search limits, decay params, …) is the in-memory `resolvedConfig`, mirrored to `effective_config_snapshot` for portability. `schema_version` is vestigial (real authority: the `schema_migrations` table). State-manager may use the closed ordinary single-key grammar to UPDATE `value` on non-manifest STATE keys (e.g., `current_phase`); it does **not** edit config via `project_meta`. The sole ordinary INSERT exception and immutable-row rules are below.

**Generic project-status convention**: use `type='project_state'`, `section='project-status'`, `subject_type='concept'`, and a project-specific authoritative SAMS project ID/UUID or established stable slug as `subject_id`. Preserve an existing schema-valid subject pair unless correcting a diagnosed defect. Guidance changes do not authorize mutation of existing rows merely for normalization.

### `effective_config_snapshot` — Portable Config Mirror (CP-050)

Key-value mirror of the complete resolved `SamsConfig`, regenerated (full-replace) every startup. **Diagnostic/portability only** — the local decision path reads the in-memory `resolvedConfig`, never this table. Read only for cross-project/federated reads against a remote DB (e.g., remote decay config when rating another project's entry) and to keep `sams.db` interpretable if `sams.json` is lost. Columns: `key` (TEXT PK), `value` (TEXT; arrays/records JSON-encoded), `regenerated_at` (TEXT).

### `project_file_manifest` — File Tracking

| Column | Notes |
|--------|-------|
| `file_path` | UNIQUE, relative to project root |
| `file_hash` | SHA-256 of raw source bytes for the last committed partition; an uncommitted new/error manifest is not certified by this field |
| `parser_type` | `markdown`, `typescript`, `python`, `plaintext` |
| `file_category` | `project_file`, `todo_registry`, `roadmap`, `spec`, `config` |
| `write_authority` | `user_authored` (agents CANNOT edit), `project` (normal), `sams_export` (SAMS-generated) |
| `index_status` | `pending`, `indexed`, `dirty`, `error`; producer work state, not by itself validity of the last committed partition |
| `layout_version` | 0 = uncertified/legacy; 2 = CP-stm-111 bounded exact-source layout |
| `scope_generation` | Selection and category/authority certification under the current source receipt |
| `source_revision` | Commit-time compare-and-set revision; no per-filesystem-event registration write |
| `decode_lossy` | 0/1; whether invalid UTF-8 was replaced in the committed decoded text |
| `error_message` | Existing nullable field; CP-stm-111 errors carry versioned kind/code/source-fingerprint JSON, never raw source text; old plain messages are unclassified |

`project_meta.file_index_source_state` is derived structural reconciliation state, not config or a manual-rescan switch. Its layout generation changes for structural layout/policy/restore/downgrade reconciliation, not ordinary edits. Read `sams_status.file_index` for source exceptions and selection/layout separately from vector progress; its `vector_progress` field only points to `vector_provenance` for per-space file coverage. A valid last-committed partition can remain searchable during pending/error work; a qualified legacy view is allowed only before the first reconciliation. These facts add no raw-write or repair authority.

### `project_files` — File Chunks

| Column | Notes |
|--------|-------|
| `file_id` | FK → project_file_manifest(id), CASCADE delete; stable file identity within this project database |
| `section_key` | Tagged kind/full-label-hash/occurrence key; not vector identity |
| `section_hash` | SHA-256 of the exact semantic section |
| `chunk_content` | Exact decoded source slice for FTS5, embedding and display; at most 2,048 UTF-16 units in layout 2 |
| `section_heading` | Bounded label, at most 512 UTF-16 units in layout 2; full heading text remains in source slices |
| `source_start_utf16` / `source_end_utf16` | Half-open decoded-source offsets, excluding the encoding BOM; legacy rows have null offsets |
| `line_start` / `line_end` | 1-based lines of that indexed source version, not proof the current file is unchanged |
| `embedding_status` | `pending`, `in_progress`, `complete`, `failed`; per-space file vector coverage is in `vector_provenance`, not here |

### `session_message_embeddings` — Session Messages for Search

Metadata for session message chunks. Joins to OpenCode session DB via `session_id` + `message_index`. Companion tables: `vec_session_messages` (vec0), `session_content_fts` (FTS5); both use this table's `id` as their rowid, so join them by `rowid = id`. `session_id` and `message_id` are UNINDEXED in `session_content_fts`: filtering it on them scans the whole FTS table on every query. Indexing progress is in `project_meta`: `session_embedding_cursor` (time) with `session_embedding_cursor_id` (`{"t","id"}`) is the batch cursor, `session_index_last_run` is the last background run's JSON summary, and `session_index_last_full_run` the last FULL run's (written only by full runs, in the same statement, so a later cleanup-only run cannot replace it; CP-stm-086 B3). `index_tables_recreated` records a startup re-creation of the index tables after a restore (B1); `sams_status` reports all three. Orphan index rows — `session_content_fts` rows, `vec_session_messages` vectors or their `vector_attribution` rows whose id has no `session_message_embeddings` row — are removed once per project by the SAMS script `scripts/cleanup-session-index-orphans.ts --database <absolute sams.db path> [--apply]` (CP-stm-086 B5), run out of process, not through `sams_sql`: report-only by default; `--apply` deletes in transactions of at most 64 rows with a 50 ms busy wait (open windows may stay open), re-tests each row inside its transaction and refuses without sqlite-vec. Run it after a backup, report-only, `--apply`, report-only, under `/sams-calibrated-sqlite-migration`. It removes the measured historical stock; it does not make orphans impossible: when sqlite-vec is unavailable, replacing changed text still leaves the old vector without metadata (on AUTOINCREMENT databases a stray row, not a wrong binding). If a later census shows orphans again, run it again. To test whether a row has a vector, read `vec_session_messages_rowids` (sqlite-vec 0.1.9's shadow table, one row per stored vector) by `rowid`: a point lookup on `vec_session_messages` itself reads about 1.5 MB per id.

### `session_index_directories` — Session Ownership and Source (CP-stm-094 E)

| Column | Notes |
|--------|-------|
| `session_id` | PK; one row per indexed session |
| `directory_key` | Nonnull = this project ADMITTED the session as its own (the certificate): a versioned key of the session's directory (`w1:` Windows, case folded; `p1:` POSIX). NULL = classified but withheld (another directory, another claimant's tenure, unresolved evidence) |
| `source_key` | The session store (OpenCode database file) whose text the index holds; required when `directory_key` is set. NULL with NULL `directory_key` = untagged legacy, absent from this window's store |

No row = indexed but not yet classified. Session search uses only certified sessions; current/named `session_list` also admits sessions by directory and recorded tenure. Repository id (`session.project_id`) never decides scope. Absence cleanup deletes only rows whose `source_key` is the cleaning store's address. Progress: `project_meta.session_scope_classification` (JSON; `state` `pending|complete|source_unreadable|source_unknown`). Unique data: kept in backups. Untagged legacy rows absent from every contributing store are removed once by `scripts/session-scope-legacy.ts --database <abs sams.db> --store <abs opencode.db> [--store ...] [--apply]`, out of process, under `/sams-calibrated-sqlite-migration`. Never edit certificates through `sams_sql`.

```sql
-- Own / withheld / source-absent legacy / unclassified counts
SELECT
  (SELECT COUNT(*) FROM session_index_directories WHERE directory_key IS NOT NULL) AS own,
  (SELECT COUNT(*) FROM session_index_directories WHERE directory_key IS NULL AND source_key IS NOT NULL) AS withheld,
  (SELECT COUNT(*) FROM session_index_directories WHERE directory_key IS NULL AND source_key IS NULL) AS source_absent_legacy,
  (SELECT COUNT(DISTINCT e.session_id) FROM session_message_embeddings e
     WHERE NOT EXISTS (SELECT 1 FROM session_index_directories d WHERE d.session_id = e.session_id)) AS unclassified;
```

### `coactivation_pairs` — Co-Access Tracking

| Column | Notes |
|--------|-------|
| `a_entry_id` / `b_entry_id` | Canonicalized: always min/max ordering. Composite PK |
| `coactivation_count` | Incremented on positive useful_score co-retrieval |
| `last_coactivated_at` | TTL anchor (default 180-day pruning) |

### `transition_counts` — State Transition Tracking

| Column | Notes |
|--------|-------|
| `from_entry_id` / `to_entry_id` | Sequential access pair. Composite PK |
| `count` | Times this transition occurred |

This build does not record transitions automatically; older builds may still add rows. Existing rows are kept for governed diagnostics and research.

### Other Tables

- `state_nodes` — Graph nodes (Phase 2)
- `write_audit_log` — AUDN audit trail (APPEND-ONLY)
- `state_lineage` — Provenance chains for merge/consolidation
- `sessions` — Session reference data
- `validation_findings` — Structured incident tracking
- `schema_migrations` — Migration tracking

Rows of `validation_findings` whose `finding_id` begins `cp104:` belong to the Search Console loop: read them freely, but record and resolve them only with `sams_finding`, which fixes their severity so no confidence trigger fires.

Search observations: search_observations/search_observation_meta are unique historical search/fetch facts, retained indefinitely with review at 1 GB. search_fetch_routes joins possible recorded main listings in a known root; it proves neither use nor cause. search_cov_state includes retained disable intent; other search_cov_* tables are regenerable word coverage. Search/status never repair them. At project onboarding the owning Principal checks sams_status; needs-build follows /sams-backup-restore's authorized maintenance procedure. This reference grants no write/purge/repair authority; DDL/lifecycle is SPEC §§3.11/3.15 and Appendix A.

### `file_search_observations` — File-Search Call Observations (CP-stm-113)

`file_search_observations` records produced file-search calls separately from the state-search/fetch population in `search_observations`. It keeps the original request, source outcomes, ranked file locations, hashes/UTF-16 lengths (not returned chunk or heading text), presentation/output facts, error code and regime. The regime carries the package version, the ranking family and, for each searched project, its file-vector-space declarations/legacy decisions and file-layout receipt (layout version, layout and scope generations, policy fingerprint), sampled after output; it is not proof of use or an exact replay snapshot. Native session/message/agent/call IDs are recorded when available; bridge message/agent/call IDs remain NULL. Root identity requires the same evidenced parent chain as `search_observations`.

`file_search_observation_meta` counts retained rows/logical payload bytes and cumulative `rows_removed`. Startup retention keeps, by default, the union of the latest 180 project-active UTC dates and newest 500 rows; `file_search_observation_days` permanently rolls up removed calls by UTC date, surface and regime. The limits are the `sams.json` keys `file_search_observation_active_days` and `file_search_observation_min_rows`; raising a limit cannot restore deleted rows. Read these tables through `sams_sql` read mode; this reference grants no manual purge, repair or installation authority. `search_observations` retention, counters, console and `search_fetch_routes` are unchanged.

DDL reference (from the canonical source):

```sql
CREATE TABLE IF NOT EXISTS file_search_observations (
  event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  observation_id TEXT NOT NULL UNIQUE,
  owner_project_uuid TEXT NOT NULL,
  executor_session_id TEXT,
  executor_message_id TEXT,
  observed_agent_id TEXT,
  host_call_id TEXT,
  root_session_id TEXT,
  root_evidence_json TEXT NOT NULL CHECK (json_valid(root_evidence_json)),
  started_at_ms INTEGER NOT NULL,
  produced_at_ms INTEGER,
  payload_version INTEGER NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  stored_payload_bytes INTEGER NOT NULL CHECK (stored_payload_bytes >= 0)
) STRICT;
CREATE INDEX IF NOT EXISTS file_search_observations_root_seq ON file_search_observations(root_session_id, event_seq);
CREATE INDEX IF NOT EXISTS file_search_observations_started ON file_search_observations(started_at_ms);
CREATE TABLE IF NOT EXISTS file_search_observation_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  events INTEGER NOT NULL DEFAULT 0 CHECK (events >= 0),
  payload_bytes INTEGER NOT NULL DEFAULT 0 CHECK (payload_bytes >= 0),
  payload_version INTEGER NOT NULL,
  rows_removed INTEGER NOT NULL DEFAULT 0 CHECK (rows_removed >= 0)
) STRICT;
CREATE TABLE IF NOT EXISTS file_search_observation_days (
  day TEXT NOT NULL,
  surface TEXT NOT NULL,
  regime_json TEXT NOT NULL CHECK (json_valid(regime_json)),
  calls INTEGER NOT NULL CHECK (calls >= 0),
  empty_pages INTEGER NOT NULL CHECK (empty_pages >= 0),
  errors INTEGER NOT NULL CHECK (errors >= 0),
  location_pages INTEGER NOT NULL CHECK (location_pages >= 0),
  cross_project_calls INTEGER NOT NULL CHECK (cross_project_calls >= 0),
  PRIMARY KEY (day, surface, regime_json)
) STRICT;
```

The migration/fresh-schema installer inserts the meta singleton with zero counts and the payload version current when it is created. Each raw event's own `payload_version` is authoritative. In version 2 (CP-stm-125 F) each `regime.projects[]` member's `embedding` object is named `vec_project_files_space_records`: the legacy table's CP-106 space records, not a record of what the call searched. `regime.request.space` (present when a searched home's files consumer is 8B-active) is the request's selected query space, and per home `read` maps it to the family that home retained when sampled after output; neither shows that a meaning arm ran, so read them with `regime.request.fallback` and the row's `meaning_skipped`, `semantic_unavailable` and `sources`. Version 3 (CP-stm-132) also records `request` when the searched homes were not all active in one space: `regime.request.off_space` [{ project_id, space }] lists the readable homes outside the space most of them were in, even when no searched home is 8B-active, so `request`'s presence alone does not show an 8B-active home. Rollups count errors separately from successful empty pages; `location_pages` means at least one location-form row. `cross_project_calls` means a non-local scope mode (`named` or `all`), not proof that remote results appeared.

### FTS5 Virtual Tables

- `state_entries_fts` — Porter stemming over title, content, section, tags, triggers
- `project_files_fts` — chunk_content, section_heading
- `session_content_fts` — Session message keyword search
- `state_entries_fts_vocab` — TF-IDF vocabulary for tag auto-generation

### Vec0 Virtual Tables (require sqlite-vec extension)

- `vec_state_entries` — 768d nomic embeddings, rowid matches `state_entries.id`
- `vec_project_files` — 768d nomic embeddings for file chunks
- `vec_session_messages` — 768d nomic embeddings for session messages
- `vec_state_nodes` — 768d embeddings for graph nodes (Phase 2)

Embedding spaces (CP-stm-108, CP-stm-122). Each consumer (`state`, `files`, `sessions`) has one row in `vector_consumers` naming the table it reads (`active_table`/`active_space`), a family being filled (`target_*`), the previous active family kept for rollback (`retained_*`), and any pin with its reason. NULL `active_space` means the legacy nomic table above. Another space's family is `<legacy table>__<first 8 hex of the space digest>`, with the same rowid and vector column as the legacy table. Each Qwen3-Embedding space stores 1024d vectors under its own suffix: 8B `__3fb765ed`, 4B `__111f07ec`, 0.6B `__6aeb9eea`. For the 8B these are `vec_state_entries__3fb765ed`, `vec_project_files__3fb765ed` and `vec_session_messages__3fb765ed`, plus `vec_state_pieces__3fb765ed` (one row per long entry; its columns include `entry_id`, `content_sha256`, `chunker_version`, `n` pieces, `spans`, `vectors` and `space_id`). Each Qwen state family also covers superseded and invalidated entries of active types. `embedding_status` describes only the nomic family; a per-space family's row is current while `vector_provenance` holds a row for it. Changed text removes that row. Setting `embedding_status='pending'` re-queues the row in nomic and, only for sessions, in each Qwen family (session text lives in `session_content_fts`). To re-make a Qwen state or file row, delete its `vector_provenance` row (`vec_table` = the family, `vec_rowid` = the source row id); for a long state entry also delete its `vec_state_pieces__<space8>` row (`entry_id` = that id). The family's drain refills the missing rows. This describes the repair route, not additional SQL write authority. `vector_family_work` holds their fill claims, attempts and `retry_after`; a row with `state='unembeddable'` exceeded the model's input limit.

---

## Federation Database (`{WORKSPACE_ROOT}/.sams/federation.db`)

### `registry_entries` — Cross-Project TODO/IDEA/OBS/PLAN Registry

| Column | Notes |
|--------|-------|
| `id` | INTEGER PK (auto-increment) |
| `entry_type` | `todo`, `idea`, `observation`, `plan` |
| `type_seq` | Per-type sequence number (display: `TODO-025`, `IDEA-003`) |
| `title` / `content` | Entry text |
| `status` | `open`, `in_progress`, `done`, `deferred`, `transferred` |
| `priority` | `critical`, `high`, `medium`, `low` (nullable) |
| `source_type` | `user_directed`, `agent_suggested` |
| `created_by_agent` / `created_in_session` / `created_in_project` | Provenance |

### Other Federation Tables

- `projects` — Project registry (path, git remote, entry counts). `active = 1` rows are current path claims, unique per stored path (`idx_projects_active_path`); inactive rows keep their address and links without holding the path. `missing_since` is the first observed unavailability of the current absence episode (UTC; compare with `julianday`). Only unlinked inactive rows are pruned, after 30 days from that clock; routes select `active = 1`.
- `project_groups` / `project_group_members` — Configurable grouping
- `registry_project_associations` — Multi-project association for registry entries
- `registry_cross_refs` — Cross-references between registry entries (`related`, `depends_on`, `blocks`, `spawned_from`, `supersedes`)
- `cross_project_notifications` — Inter-project communication
- `path_history` — Rename tracking
- `user_preferences` — User settings

---

## `sams_sql` Usage

### Access Model

- **Audience**: State-manager ONLY. Other agents task state-manager for complex queries.
- **Default mode**: `read` — one statement on a readonly connection with `PRAGMA query_only = ON` (this project; `project:` another registered project; or federation)
- **Write mode**: `mode: 'write'` — uses governed write connection with Layer 3 pre-execution validation

### Parameters

```
query:        SQL string (no semicolons — multi-statement prevention)
params:       Positional bind parameters array. Ordinary writes accept string | finite number | boolean | null | signed 64-bit bigint; JSON transports cannot encode bigint. Objects, arrays, Uint8Array/BLOB values, undefined, symbols/functions, non-finite numbers, and out-of-range bigints reject as indexed invalid_sql_param before SQL or audit.
target:       'project' (default) | 'federation'
mode:         'read' (default) | 'write' | 'maintenance'
write_tables: Required when mode='write' or 'maintenance' — declares target tables
reason:       Recommended for mode='write'; required for mode='maintenance' and the manifest exception
project:      Read mode only, target:'project': another registered project's name or UUID
on_behalf_of_session_id: Maintenance mode: directing agent's session ID; ignored in read/write
on_behalf_of_actor_type: Maintenance mode: directing agent's framework role; ignored in read/write
on_behalf_of_actor_id:   Maintenance mode: directing agent's identity; ignored in read/write
```

### Read Mode

Read mode allows `SELECT`, `WITH`, `PRAGMA` on ALL tables in the target database. Max 1000 rows. There is no enforced time limit; a query over five seconds is noted afterwards only when debug logging is enabled.

These checks prevent accidental damage and keep SAMS's derived indexes, versions and lineage consistent; they are not a barrier against a process that opens the database file directly.

#### Confirm a state entry's physical vector, locally or in another project

Retrieve the entry with `sams_get_state` and use its returned stored `entry_id`. Run `sams_sql` with `mode:'read'`, `target:'project'`, and `project:'<name-or-UUID>'` for another project:

```sql
SELECT se.entry_id, se.version, se.embedding_status,
       EXISTS(SELECT 1 FROM vec_state_entries v WHERE v.rowid = se.id) AS vector_exists
FROM state_entries se WHERE se.entry_id = ?
```

One row distinguishes 1 from 0; zero rows means the entry was not found by this predicate; an extension/table error leaves presence unknown. Presence alone does not establish freshness, dimension or attribution. This checks the nomic table. If `SELECT active_table FROM vector_consumers WHERE consumer='state'` names another table, search reads that one: replace `vec_state_entries` with it, and read currency from `vector_provenance` (`vec_table` = that table, `vec_rowid = se.id`), not `embedding_status`. A long entry (over 2,048 UTF-16 units) is fully covered only while `vec_state_pieces__<space8>` also holds its row with `content_sha256` matching its text; a text change deletes that row.

### Write Mode — Project Target

| Table | Allowed Operations |
|-------|-------------------|
| `delegation_events` | UPDATE on enrichment columns only: `quality_score`, `quality_label`, `context_package_type`, `output_mode` |
| `validation_findings_api` | INSERT (view with INSTEAD OF trigger) |
| `project_meta` | Closed single-key UPDATE of non-manifest `value`; plus the one exact insert-once `migration_manifest` statement below |

**Denied**: `state_entries`, `state_history`, `write_audit_log`, `tool_write_log`, `session_agents` — use dedicated tools (`sams_assessment` for assessments).

#### Exact `migration_manifest` INSERT exception

The only ordinary `project_meta` INSERT is this byte-exact SQL:

```sql
INSERT INTO project_meta (key, value) VALUES (?, ?)
```

Use `target:'project'`, `mode:'write'`, exact `write_tables:['project_meta']`, a nonblank `reason`, and exact two-element params `['migration_manifest', canonicalJson]`. `canonicalJson` must be the unchanged string emitted by `/state-migration` aggregate `preflight-manifest`; it is a string, at most 1 MiB, and passes the shared closed `MigrationManifestV1` parser/canonicalizer. Do not parse or reserialize it. Alternate SQL casing/spacing, literal keys/JSON, comments, conflict clauses, named/numbered placeholders, extra columns/params/tables, upserts, subqueries, multi-row values, `RETURNING`, federation routing, and noncanonical JSON are not authorized.

The insert runs under `BEGIN IMMEDIATE` only while exact `migration_status` is `not_started` or `in_progress`. Absent → insert plus same-transaction `tool_write_log`; byte-identical canonical retry → typed no-op (`row_count:0`, no new audit); malformed/different existing row → `migration_manifest_conflict`; audit failure rolls back the row. Adopted/opted-out/missing/malformed/other lifecycle values cannot create it through ordinary mode. Read it with ordinary `mode:'read'`; correction of a genuinely wrong row remains maintenance, not a second ordinary write path.

#### Closed ordinary `project_meta` UPDATE grammar

Every ordinary UPDATE, whether or not a manifest exists, must consume the whole statement as exactly:

```text
UPDATE project_meta SET value = <single-quoted string literal | ?> WHERE key = <single-quoted string literal | ?>
```

Keywords are case-insensitive and whitespace may vary. Identifiers are unquoted; placeholders are unnumbered positional `?`; exact param arity/order is required; bound value/key parameters must be strings; and the resolved key must be nonblank and not `migration_manifest`. Reject UPDATE conflict modifiers, comments, quoted/alternate identifiers, extra assignments/columns/params/predicates, numbered/named placeholders, `IN`, `OR`, `AND`, expressions, functions, subqueries, parentheses, `COLLATE`, `RETURNING`, or trailing syntax. Accepted updates execute with their audit under `BEGIN IMMEDIATE` and a before/after manifest existence/value/`modified_at` invariant. This closed grammar corrected the former SET-presence hole; broader internal counter/cursor SQL does not traverse this agent-facing validator.

### Maintenance Mode (`sams_sql` `mode:'maintenance'`)

`sams_sql` `mode:'maintenance'` is the state-manager-only privileged path for recovery/correction — folded into `sams_sql` (no separate tool, no config flag). `sams_sql` itself stays `allow`, so ordinary read/write never prompt; the handler raises `ctx.ask` for the maintenance branch only, under the distinct permission key `sams_sql:maintenance`. SAMS sets no rule for that key, so the user's permission rules and the host default decide: with OpenCode's default and no user rule, maintenance runs without a prompt, including in headless runs. A user `ask` (for the key, or a broader rule such as `*`) restores per-operation approval, scoped by the pattern `sams_sql:maintenance:${sessionID}` so a TUI "Always allow" covers only the calling session; a user `deny` disables maintenance. It requires `reason`, `write_tables`, and a single `INSERT`/`UPDATE`/`DELETE`; default `max_rows` is 1 (logical rows) and the hard cap is 50.

Use governed tools first:

| Need | Tool |
|------|------|
| State-entry content/framing assimilation | `sams_update` |
| Label-only type reclassification preserving the same entry | `sams_update` with `type` and mandatory `reason` |
| Conceptual replacement or working-model content evolution | `sams_supersede` |
| Type change coupled to reconceptualized content | `sams_supersede` with successor `type` |
| Ordinary governed telemetry writes | `sams_sql` |
| Safe non-content recovery/correction or recoverable app-table repair | `sams_sql` `mode:'maintenance'` |

Maintenance policy:

| Class | Rule |
|-------|------|
| A — governed state-evolution surface | Raw edits to `state_entries.type`, `content`, `title`, `section`, `tags`, `triggers`, `content_hash`, `estimated_tokens`, `compact_summary`, `embedding_status`, or `metadata` are refused and redirected to `sams_update`/`sams_supersede`. Raw `type` edits use violation `type_reclassify_redirect` because reclassification must re-derive `injection_priority`/`foundational`. |
| B — recoverable maintenance | Raw `INSERT`/`UPDATE`/`DELETE` may operate on safe `state_entries` columns (`director_session_id`, actor/lifecycle/classification/scoring fields except `type`; not `executor_session_id`) and recoverable app tables such as `session_agents`, `delegation_events`, `validation_findings`, `retrieval_feedback`, `coactivation_pairs`, `transition_counts`, `sessions`, `injection_log`, `state_lineage`, `project_meta`, `state_nodes`, and `state_edges`. |
| C — hard floor | DDL, `load_extension`, multi-statement SQL, audit/history/schema tables, FTS/vec internals, `state_entries.id`/`entry_id` mutation, and hard `DELETE FROM state_entries` are always refused. |

Every successful statement is logged to `tool_write_log` with `tool_name='sams_sql'`, `side_effects.gate='sams_sql:maintenance'`, a before-image, and `driver_changes` (raw `.changes`, for forensics). The blast cap counts **logical** rows — UPDATE/DELETE by the before-image WHERE-matched set, INSERT by the target-table COUNT delta — so it is trigger-immune (bun:sqlite `.changes` includes trigger side-effects, e.g. the `AFTER INSERT ON validation_findings` trigger that writes to `state_entries`). `state_entries` updates also bump `version`/`modified_at`, append `state_history` with `[MAINTENANCE_EDIT]`, write `write_audit_log`, and increment `backup_change_counter`. Fail-closed guards refuse numbered/mixed `?N` placeholders, a literal `?` inside a string literal, and volatile predicates (`random()`, `datetime('now')`, `CURRENT_TIMESTAMP`) in a maintenance WHERE clause.

### Write Mode — Federation Target

| Table | Allowed Operations |
|-------|-------------------|
| `registry_entries` | INSERT, UPDATE, DELETE |
| `registry_project_associations` | INSERT, DELETE |
| `registry_cross_refs` | INSERT, DELETE |
| `project_groups` | INSERT, UPDATE, DELETE |
| `project_group_members` | INSERT, DELETE |

**Denied**: `projects`, `cross_project_notifications`, `path_history`, `user_preferences`, `schema_migrations`.

---

## Useful Query Patterns

### 1. Find entries by subject

**Invocation:** `target: 'project'`, `mode: 'read'`
```sql
SELECT entry_id, type, title, confidence, epistemic_status
FROM state_entries
WHERE subject_type = ?1 AND subject_id = ?2
  AND invalid_at IS NULL
ORDER BY modified_at DESC
```

### 2. Trace supersession chains

**Invocation:** `target: 'project'`, `mode: 'read'`
```sql
WITH RECURSIVE chain(id, entry_id, supersedes_id, depth) AS (
  SELECT id, entry_id, supersedes_id, 0 FROM state_entries WHERE entry_id = ?1
  UNION ALL
  SELECT se.id, se.entry_id, se.supersedes_id, c.depth + 1
  FROM state_entries se JOIN chain c ON se.id = c.supersedes_id
)
SELECT * FROM chain ORDER BY depth
```

### 3. Check injection history for a session

**Invocation:** `target: 'project'`, `mode: 'read'`
```sql
SELECT il.injection_type, il.injected_at, il.still_in_context,
       se.entry_id, se.title, se.type
FROM injection_log il
JOIN state_entries se ON se.id = il.state_entry_id
WHERE il.session_id = ?1
ORDER BY il.injected_at DESC
```

### 4. Analyze retrieval effectiveness (low-rated entries)

**Invocation:** `target: 'project'`, `mode: 'read'`
```sql
SELECT se.entry_id, se.title, se.type,
       AVG(rf.useful_score) AS avg_score,
       COUNT(*) AS rating_count,
       se.negative_feedback_count
FROM retrieval_feedback rf
JOIN state_entries se ON se.id = rf.state_entry_id
GROUP BY rf.state_entry_id
HAVING AVG(rf.useful_score) < 0.3
ORDER BY avg_score ASC
```

### 5. Find merge candidates (same subject, similar content)

**Invocation:** `target: 'project'`, `mode: 'read'`
```sql
SELECT a.entry_id AS entry_a, b.entry_id AS entry_b,
       a.title, b.title, a.type, a.subject_id
FROM state_entries a
JOIN state_entries b ON a.subject_type = b.subject_type
  AND a.subject_id = b.subject_id
  AND a.id < b.id
WHERE a.invalid_at IS NULL AND b.invalid_at IS NULL
  AND a.type = b.type
  AND (a.preserve_until IS NULL OR julianday(a.preserve_until) <= julianday('now'))
  AND (b.preserve_until IS NULL OR julianday(b.preserve_until) <= julianday('now'))
  AND a.injection_priority != 'ALWAYS_LOADED' AND b.injection_priority != 'ALWAYS_LOADED'
```
Use `sams_search` with `subject_type`/`subject_id` filters to check semantic similarity before merging.

### 6. Registry operations (federation target)

**Insert a new registry entry** (a TODO here), allocating its `type_seq` inside the INSERT so that concurrent writers cannot take the same number:
**Invocation:** `target: 'federation'`, `mode: 'write'`, `write_tables: ['registry_entries']`
```sql
INSERT INTO registry_entries (entry_type, type_seq, title, content, status, priority, source_type, created_by_agent, created_in_session, created_in_project)
VALUES ('todo', (SELECT COALESCE(MAX(type_seq), 0) + 1 FROM registry_entries WHERE entry_type = 'todo'), ?1, ?2, 'open', ?3, ?4, ?5, ?6, ?7)
```

**Read back its ID and number:**
**Invocation:** `target: 'federation'`, `mode: 'read'`
```sql
SELECT id, type_seq FROM registry_entries WHERE entry_type = 'todo' AND created_in_session = ?1 AND title = ?2 ORDER BY id DESC LIMIT 1
```

**Associate entry with project:**
**Invocation:** `target: 'federation'`, `mode: 'write'`, `write_tables: ['registry_project_associations']`
```sql
INSERT INTO registry_project_associations (registry_id, project_id) VALUES (?1, ?2)
```

**Status lifecycle:** `open` → `in_progress` → `done` / `deferred` / `transferred`. Update `status` with `completion_note`, `deferred_until` or `transferred_to` as the new status calls for (`write_tables: ['registry_entries']`).

**IDs:** `type_seq` counts per `entry_type`; allocate it inside the INSERT, as above, never from a separate read, which a concurrent writer can race; display as `TODO-025`, `IDEA-004`, `OBS-012`, `PLAN-003`.

**Approval and export:** every registry entry is user-approved; create one only when the director relays the user's approval. On request or during maintenance, write a Markdown export to `{WORKSPACE_ROOT}/.sams/export/registry-export.sams-export.md`, built from a read of `registry_entries`; SAMS has no export command, and file indexing skips `*.sams-export.*` files.

### 7. Agent task affinity (via view)

**Invocation:** `target: 'project'`, `mode: 'read'`
```sql
SELECT * FROM agent_task_affinity
WHERE task_type = ?1
ORDER BY quality_ratio DESC
```
The view groups by agent ID across every model it ran; read it as role history, not one model's record (pattern 10 gives one model's rows).

### 8. Temporal change triage (what changed since session X)

**Invocation:** `target: 'project'`, `mode: 'read'`
```sql
SELECT se.entry_id, se.type, se.title,
  CASE
    WHEN se.created_session_index >= ?1 THEN 'NEW'
    WHEN se.modified_at > (SELECT started_at FROM sessions WHERE session_index = ?1) THEN 'MODIFIED'
    WHEN se.invalid_at IS NOT NULL
      AND se.invalid_at > (SELECT started_at FROM sessions WHERE session_index = ?1) THEN 'INVALIDATED'
  END AS change_type
FROM state_entries se
WHERE se.created_session_index >= ?1
   OR se.modified_at > (SELECT started_at FROM sessions WHERE session_index = ?1)
   OR (se.invalid_at IS NOT NULL
       AND se.invalid_at > (SELECT started_at FROM sessions WHERE session_index = ?1))
ORDER BY se.modified_at DESC
```

### 9. Record an assessment (Dual Output Protocol)

Accompanies Session Performance narrative entries per SPEC §9.4.6. Record with `sams_assessment` action `record`, one item per agent per task type per assessed session. **Filling the item.** Use the caller's `agent_assessments` data when provided. Where it is absent, source `agent_id` from the session and delegation record (`session_info`, `delegation_events.callee_agent_id`), set `agent_role` to a framework-established role when the vocabulary in the `session_agents` table above admits it and omit it otherwise, and synthesize the descriptive fields — `task_type`, `task_description`, `quality_rating`, `notes` — from the narrative content. Where an agent's identity cannot be established, write the narrative entry and the rows you can, and report the gap. Where a supplied identity plainly conflicts with delegation evidence already in front of you, surface the discrepancy for resolution and record that row once the identity is resolved. The tool skips a repeat of an existing row and says so.

To find a row's `id`:
**Invocation:** `target: 'project'`, `mode: 'read'`
```sql
SELECT id, session_id, agent_id, assessed_session_id, task_type, quality_rating, model, model_basis, created_at
FROM session_agents WHERE session_id = ?1 AND agent_id = ?2
```

### 10. One agent model's assessment rows

For writing or reviewing a per-model profile (state-manager item 5).
**Invocation:** `target: 'project'`, `mode: 'read'`
```sql
SELECT id, session_id, agent_id, task_type, task_description, quality_rating, notes, model_basis, created_at
FROM session_agents
WHERE model = ?1 AND agent_id IN (SELECT value FROM json_each(?2))
  AND model_basis IN ('named', 'notes', 'tree', 'config')
  AND json_extract(model_evidence, '$.inputs.agent_id') = agent_id
  AND json_extract(model_evidence, '$.inputs.session_id') = session_id
  AND json_extract(model_evidence, '$.inputs.assessed_session_id') IS assessed_session_id
  AND json_extract(model_evidence, '$.inputs.created_at') = created_at
  AND (model_basis = 'named' OR json_extract(model_evidence, '$.inputs.notes') IS notes)
ORDER BY created_at DESC
```
**Params:** `['<providerID>/<modelID>', '["<role>", "<v1 IDs that map to it>"]']`, for example `['openai/gpt-6.1-sol', '["associate","associate-gpt","associate-opus","associate-gemini","associate-fable","associate-kimi","associate-glm","associate-deep"]']`. The `model_evidence` conditions drop rows changed after their model was derived, as session start does; ported rows also depend on their notes.

### 11. Correct or delete an assessment

Find the row with pattern 9, then call `sams_assessment` action `correct` (fields to change and a `reason`) or `delete` (`id` and `reason`). A row naming an assessed session whose model reads as unknown — after a host read failed, or after an edit outside the tool — is refreshed by `correct` with only its `id` and a `reason`. A correction that would duplicate another row's director session, agent, task type and assessed session is refused with that row's ID: resolve the two deliberately.

### 12. Recent produced file searches (CP-stm-113)

**Invocation:** `target: 'project'`, `mode: 'read'`
```sql
SELECT event_seq, started_at_ms, executor_session_id,
       json_extract(payload_json, '$.surface') AS surface,
       json_extract(payload_json, '$.request.values.query') AS query,
       json_array_length(payload_json, '$.page') AS page_rows,
       json_extract(payload_json, '$.error_code') AS error_code,
       json_extract(payload_json, '$.regime') AS regime
FROM file_search_observations
ORDER BY event_seq DESC
LIMIT 20
```

This reads produced/attempted calls, not consumption or usefulness. Compare like regimes; the rows are not a combined state-search/file-search population. Retention means an absent raw row can have been removed; historical usage counts remain in the daily rollups.

---

## Key Constants Reference

### Scoring

These content-gate and phase constants remain for public/legacy scoring helpers; session-start selection does not call them.

| Constant | Value | Purpose |
|----------|-------|---------|
| `CONTENT_GATE_CENTER` | 0.35 | Sigmoid midpoint — cosine producing 0.50 gate |
| `CONTENT_GATE_STEEPNESS` | 12.0 | Sigmoid sharpness |
| `CONTENT_GATE_FOUNDATIONAL_FLOOR` | 0.40 | Floor for foundational entries |
| `CONTENT_GATE_DEFAULT_FLOOR` | 0.10 | Floor for non-foundational entries |
| `PHASE_BOOST_MULTIPLIER` | 1.3 | Phase-match boost |

### AUDN Dedup

REINFORCE occurs only when content matches after the existing date/whitespace normalization. Similarity never reinforces; a match at the applicable threshold returns MERGE_SUGGESTED.

| Constant | Value | Purpose |
|----------|-------|---------|
| `AUDN_MERGE_THRESHOLD` | 0.75 | Minimum cosine similarity for MERGE_SUGGESTED in nomic's space |
| `AUDN_FTS5_MERGE_THRESHOLD` | 0.60 | Minimum Jaccard overlap for MERGE_SUGGESTED when no embedding is available |

Thresholds belong to the embedding space. A project whose state consumer is active in a Qwen3-Embedding space compares the write's vector with that family at the space's duplicate threshold instead of 0.75, and sams_merge's coherence warning fires below the space's merge threshold instead of 0.70: 8B 0.591 and 0.552, 4B 0.542 and 0.502, 0.6B 0.5 and 0.444. If that space's model is unavailable at write time, the check uses words (0.60).

Entries of type agent_state in section Session Performance skip similarity checks, but not normalized-content matching.

sams_merge refuses sources with a future preserve_until or that are always-loaded; age does not block a merge.

### Injection

| Constant | Value | Purpose |
|----------|-------|---------|
| `DEFAULT_MAX_INJECTION_TOKENS` | 25000 | Advisory held-model/recent-changes default |
| `INDEX_TOKEN_BUDGET` | 8000 | Separate firm default for the session-start task block and the ranked index; resolved 0 turns both off |
| `TIER_1_BUDGET_RATIO` | 0.25 | Legacy public helper value; not used by session-start selection |
| `PHASE_RESERVED_RATIO` | 0.40 | Legacy fill-helper value; not used by session-start selection |
| `SUBJECT_DAMPENING_FACTOR` | 0.7 | Legacy fill-helper value; not used by session-start selection |

### Decay & Accessibility

| Constant | Value | Purpose |
|----------|-------|---------|
| `W_SESSION` | 1.0 | Primary decay weight (session distance) |
| `W_CALENDAR` | 0.3 | Secondary weight (log calendar days) |
| `STABILITY_BASE` | 8.0 | Session-unit stability base |
| `STABILITY_MIN` / `STABILITY_MAX` | 3.0 / 100.0 | Session-unit stability bounds |
| `RS_FLOOR` | 0.05 | Retrieval strength floor |

### Status Multipliers

| Status | Multiplier |
|--------|-----------|
| `verified` / `asserted` | 1.00 |
| `hypothesis` | 0.75 |
| `disputed` | 0.60 |
| `eliminated` | 0.25 |
| `superseded` | 0.10 |

### Activation

| Constant | Value | Purpose |
|----------|-------|---------|
| `ACTIVATION_THRESHOLD` | 0.45 | Minimum effective_activation |
| `ACTIVATION_KEYWORD_WINDOW` | 5 | Recent user messages for stimulus |
| `NOVELTY_GATE_THRESHOLD` | 0.90 | Cosine threshold for redundancy suppression |

### Rating Effects

The `sams_rate_retrieval` tool description states what a rating does, including how an entry that replaced others counts their ratings.
