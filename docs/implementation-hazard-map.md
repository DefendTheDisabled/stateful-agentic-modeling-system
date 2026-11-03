# SAMS v0.21.1 — Implementation Hazard Map
Author: Principal-Partner 2026-03-13
Edited by: Partner-Opus 2026-10-13T20:50-05:00 — CP-stm-081 final: HM-03-006 search's clamped retrieval strength beside Mode 1's (C9; complete session-plus-calendar distance, re-audit R2); HM-04-002 native sams_search line layout (C8)
Edited by: Partner-GPT 2026-10-13T22:35-05:00 — CP-stm-083 C3/C6: own-score scope/merge and distinct query/metadata tie rules; readonly target context and truthful source status; CP-081 clamp/layout preserved
Edited by: Partner-GPT 2026-10-14T22:17-05:00 — scope old automatic-injection hazards to legacy helpers while preserving search-specific guidance
Edited by: Partner-GPT 2026-10-15T03:22-05:00 — integration-2 preserves CP-stm-083's search hazards and CP-stm-085's limited legacy-injection qualification; no hazard-body rewrite.
Edited by: Partner-Opus 2026-10-16T20:33-05:00 — CP-stm-087: HM-03-014..019 (B2c default, coverage freshness, IDF population, external index work, L1 fallback, A2 truthfulness); R0 search hazards scoped
Edited by: Partner-GPT 2026-10-28T06:10:27-05:00 — CP-stm-111: HM-XM-009 current-source eligibility and constant-count JSON hard-name rejection; KNN budgets unchanged.

**Session-start scope (CP-stm-085).** Hazards below concerning scored full-body fill, content-gate/MMR selection, per-tier caps or private reintroduction concern retained legacy helpers/older starts, not the new automatic selector. The retained injection scorer now bounds retrieval strength and falls back to calendar distance when its chosen session anchor is unavailable; old unclamped-Mode-1 comparisons are historical. Current selector hazards instead follow SPEC §5.5 (head union, leases and firm Index fitting), §6.4 (global yield) and §6.5/§2.7 (selection and delivery). Preserve the separate CP-stm-081 search rules; this scoped note is not a blanket retirement or a new audit of every old hazard.

---

## Purpose

This document catalogs every known implementation trap derived from 7 assessment iterations, 10+ change proposals, and 50+ agent-sessions of specification development. Each entry describes a specific mistake an implementing agent is likely to make based on patterns observed during assessment.

These are not hypothetical warnings — every hazard was either (a) a bug found and fixed during assessment that could be recreated by an agent reading an older pattern, (b) a confusable concept that assessment agents themselves mixed up, or (c) a non-obvious constraint that isn't immediately apparent from a single reading of the spec.

**This is the single highest-ROI pre-implementation artifact.** An agent that reads their module's section before coding avoids the exact class of errors that consumed 6 of 7 assessment iterations to find and fix.

## How to Use

1. **Before coding a module**, read that module's section below
2. Each entry has a short title, spec reference, what the trap is, what wrong looks like, what right looks like, and why it matters
3. Entries marked with source CPs trace back to specific assessment findings
4. Cross-module hazards at the end apply to everyone

---

## Module 0+1: Foundation & Schema

### HM-01-001: bun:sqlite, NOT better-sqlite3
- **Spec**: §2.1 (L300–306)
- **Discovered**: CP-004 / Assessment 3
- **Trap**: Using `better-sqlite3` as the SQLite binding
- **Wrong**: `import Database from 'better-sqlite3'`
- **Right**: `import { Database } from 'bun:sqlite'` — use Bun's native binding
- **Why**: better-sqlite3 has ABI compatibility issues with Bun. bun:sqlite is 3-6× faster, has `loadExtension()`, supports `{readonly: true}` constructor option, and is the only tested binding.

### HM-01-002: SQLite lacks native TANH — implement manually
- **Spec**: §5.2 (L2229–2233), §7.4
- **Discovered**: CP-001 / Assessment 1 (v0.11 BM25 sign bug)
- **Trap**: Calling `TANH()` in SQL or using wrong sign convention
- **Wrong**: `TANH(raw_bm25)` or `SELECT TANH(x)` — SQLite has no TANH function
- **Right**: `(EXP(-2.0 * raw_bm25) - 1.0) / (EXP(-2.0 * raw_bm25) + 1.0)` — note the negation of raw_bm25 (FTS5 scores are negative; more negative = better match)
- **Why**: The v0.10 spec had `tanh(raw_bm25)` which was sign-wrong — GPT 5.4 caught this in Assessment 1. The double negation (`-2.0 * raw_bm25` where `raw_bm25 < 0`) produces positive input to the exponential, giving correct [0,1) output.

### HM-01-003: sqlite-vec DDL must be dynamic and separate
- **Spec**: §3.9 (L759–771)
- **Discovered**: CP-005.18 / Assessment 4
- **Trap**: Including vec0 virtual table creation in the core schema migration
- **Wrong**: Putting `CREATE VIRTUAL TABLE vec_state_entries USING vec0(...)` in the same migration script as core tables
- **Right**: Core migration first (always succeeds), then `loadExtension('vec0')` on internal connection in try/catch, then vec0 DDL in a separate try/catch. If either fails: `vec_available = false`, proceed in FTS5-only mode.
- **Why**: vec0 uses extension-specific DDL syntax. If the extension isn't loaded (missing binary, architecture mismatch), the DDL fails — and if it's in the core migration, SAMS won't start at all.

### HM-01-004: Three project connections and the native/SQL extension boundary
- **Spec**: §5.1 (sams_sql security model)
- **Discovered**: CP-005.01 / Assessment 4
- **Trap**: Using a single database connection for everything
- **Wrong**: Treating the internal handle as the tool-write connection or the only native loader, or claiming an agent-SQL connection has no loaded extension.
- **Right**: Project handles: (1) **Read connection** opened with `{readonly: true}`, initially setting `PRAGMA query_only = ON`, for project `sams_sql` reads; (2) **Governed write connection** for validated agent writes/approved maintenance and ordinary SAMS tools; (3) **Internal connection** for vec0 DDL, never agent SQL. All three load sqlite-vec natively when available, as do routed target handles. Federation read/write SQL shares a writable handle with no query-only/read-only engine barrier and no extension loaded. Layer 4's boundary is the code-selected native load versus SQL `load_extension()`: the SQL function is disabled on tested Bun 1.3.14 / Windows x64, independently of Layer 3's token ban; registered extension functions/modules remain callable. Reverify the engine boundary for another binding/platform or a binding change.
- **Why**: Native loading does not enable the SQL loader. Connection separation, validation and the tested engine property are distinct controls, not a claim of complete SQL security; the outstanding PRAGMA/native-pointer/elapsed-time findings are outside CP-stm-082 (§10).

### HM-01-005: Embedding model is @huggingface/transformers v3, not @xenova
- **Spec**: §2.7 (Integration Specifications)
- **Discovered**: CP-004 / Assessment 3
- **Trap**: Using the outdated `@xenova/transformers` package
- **Wrong**: `import { pipeline } from '@xenova/transformers'`
- **Right**: `import { pipeline } from '@huggingface/transformers'` (v3+)
- **Why**: @xenova/transformers is unmaintained. v3 moved to @huggingface scope with different API surface.

### HM-01-006: Embedding task prefixes are required
- **Spec**: §4.5 (EmbeddingProvider interface)
- **Discovered**: CP-004 / Assessment 3
- **Trap**: Passing raw text to the embedding model without task prefixes
- **Wrong**: `embed("Case theory for breach of contract")`
- **Right**: `embedDocument("search_document: Case theory for breach of contract")` for indexing, `embedQuery("search_query: What is the case theory?")` for retrieval
- **Why**: nomic-embed-text-v1.5 uses task prefixes to distinguish indexing from retrieval. Without them, retrieval quality degrades because the embedding space is misaligned.

### HM-01-007: EmbeddingProvider interface is async
- **Spec**: §4.5 (L1410–1415)
- **Discovered**: CP-005.02 / Assessment 4
- **Trap**: Implementing embedDocument/embedQuery as synchronous functions
- **Wrong**: `embedDocument(text: string): Float32Array`
- **Right**: `embedDocument(text: string): Promise<Float32Array>` — Transformers.js inference returns a Promise
- **Why**: The original spec had synchronous signatures. Transformers.js model.run() is async. All callers must await.

### HM-01-008: session_counter in project_meta is the source of truth for session_index
- **Spec**: §3.1, §3.16
- **Discovered**: CP-001.03 / Assessment 1
- **Trap**: Generating session_index from a different source or forgetting to increment
- **Wrong**: Deriving session_index from COUNT(*) on sessions table, or from timestamps
- **Right**: Atomically read+increment `project_meta.session_counter` via `UPDATE project_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'session_counter' RETURNING CAST(value AS INTEGER)`
- **Why**: Session index must be monotonically increasing per-project. It's the primary distance metric for hybrid decay. A gap or duplicate corrupts scoring for all entries.

### HM-01-009: injection_log CHECK constraint has 8 values
- **Spec**: Appendix A (injection_log DDL)
- **Discovered**: CP-009.01 / Assessment 7 (3/3 agent convergence)
- **Trap**: Using the old 3-value or 5-value CHECK constraint
- **Wrong**: `CHECK (injection_type IN ('base_injection','activation','reintroduction'))` or any subset
- **Right**: `CHECK (injection_type IN ('initial','search_result','explicit_get','refresh','activation','mode3_retrieval','critical_monitor','reintroduction'))`
- **Why**: The strongest convergent finding in R7 — all 3 agents independently flagged this. Any Mode 3 retrieval logging or critical monitor injection would fail at INSERT with the old constraint. The CP-009 description itself was wrong (listed only 3 old values) — Partner discovered the actual DDL had 5 different values and preserved all while adding 3 new ones.

### HM-01-010: actor_type enum — ACF roles map to 'agent'
- **Spec**: §2.6 (Decision 45, actor_type translation table)
- **Discovered**: CP-009.02 / Assessment 7
- **Trap**: Storing ACF role names directly in actor_type columns
- **Wrong**: `INSERT INTO state_entries (..., actor_type) VALUES (..., 'principal')` — violates CHECK constraint
- **Right**: Translate at plugin validation layer: principal/associate/partner/assistant/state-manager/acf-explorer → `'agent'`. Specific identity goes in `actor_id` (e.g., `'Principal-Opus'`).
- **Why**: actor_type is a 4-value category enum (`agent`, `user`, `icm`, `system`). ACF role granularity is preserved in actor_id, not actor_type.

### HM-01-011: delegation_events.output_mode needs DEFAULT
- **Spec**: §3.18 (Appendix A DDL)
- **Discovered**: CP-009.03 / Assessment 7
- **Trap**: Defining output_mode as `TEXT NOT NULL` without a default
- **Wrong**: `output_mode TEXT NOT NULL` — plugin auto-creates rows from hook data but can't determine output_mode at that point
- **Right**: `output_mode TEXT DEFAULT 'unknown'` — can be updated later via enrichment
- **Why**: The `tool.execute.after` hook provides session IDs and agent name but NOT output_mode. Row creation fails without a default.

---

## Module 2: Write Path

### HM-02-001: Async embedding BEFORE transaction — CRITICAL
- **Spec**: §4.1 (L1033–1042), §4.2
- **Discovered**: CP-006.01 / Assessment 5 (CRITICAL)
- **Trap**: Running `await embedDocument()` inside a `BEGIN IMMEDIATE` transaction
- **Wrong**: `BEGIN IMMEDIATE; const emb = await embedDocument(content); INSERT ...; COMMIT;` — holds write lock for 50-2000ms during model inference
- **Right**: `const emb = await embedDocument(content); BEGIN IMMEDIATE; INSERT ...; COMMIT;` — async first, then fast synchronous transaction
- **Why**: SQLite write lock during inference blocks ALL concurrent database writes (background backfill, parallel state-manager writes) and causes SQLITE_BUSY errors. This was the only CRITICAL finding in Assessment 5.

### HM-02-002: AUDN hash check BEFORE embedding
- **Spec**: §4.1, §4.2, §4.3 Step 0
- **Discovered**: CP-007.04 / Assessment 6
- **Trap**: Computing expensive embedding before checking for exact hash match
- **Wrong**: `const emb = await embedDocument(content); const hash = computeHash(content); /* then check hash */`
- **Right**: `const hash = computeHash(normalized); /* check hash first */ if (exactMatch) { REINFORCE without embedding; return; } const emb = await embedDocument(normalized); /* then AUDN similarity */`
- **Why**: SHA-256 hash check is <1ms. Embedding is 50-2000ms. On exact match (REINFORCE), the embedding is unnecessary. The spec had contradictory ordering across §4.1, §4.2, and §4.3 — all were aligned to hash-first in CP-007.04.

### HM-02-003: Embedding circuit breaker returns null
- **Spec**: §4.5 (after EmbeddingProvider interface)
- **Discovered**: CP-005.03 / Assessment 4
- **Trap**: Not handling null returns from the embedding provider
- **Wrong**: Assuming embedDocument/embedQuery always return Float32Array
- **Right**: On timeout (200ms for queries, 2000ms for documents), provider returns `null`. Callers handle: content_gate defaults to 1.0, vec0 search omitted from RRF, MMR skipped, activation semantic similarity = 0.0.
- **Why**: Model inference can hang. Without a circuit breaker, a stalled embedding blocks the entire write or injection pipeline.

### HM-02-004: Write tools must use BEGIN IMMEDIATE
- **Spec**: §4.1 (transaction requirement)
- **Discovered**: CP-005.20 / Assessment 4
- **Trap**: Using `BEGIN` (deferred) instead of `BEGIN IMMEDIATE` for write transactions
- **Wrong**: `BEGIN; INSERT ...; COMMIT;` — deferred lock acquired mid-transaction
- **Right**: `BEGIN IMMEDIATE; INSERT ...; COMMIT;` — write lock acquired at transaction start
- **Why**: Deferred transactions can fail with SQLITE_BUSY mid-transaction when another writer acquires the lock between BEGIN and the first write statement. IMMEDIATE prevents contention-related mid-transaction failures.

### HM-02-005: foundational auto-defaulting is application logic, not SQL
- **Spec**: §3.2 (state_entries), §4.2 Step 2, §4.4
- **Discovered**: CP-001.02 / Assessment 1
- **Trap**: Setting foundational=1 via SQL DEFAULT for certain types
- **Wrong**: SQL DEFAULT that conditionally sets foundational based on type — can't be done in standard DDL
- **Right**: SQL DEFAULT is 0. Application code in §4.2 Step 2 sets foundational=1 for types `constraint` and `project_state`. `working_model` defaults to 0 — agents explicitly flag foundational working_model entries.
- **Why**: Not all working_model entries are foundational. Speculative hypotheses and damages models may not warrant the content_gate floor. Agents make the judgment call.

### HM-02-006: sams_write MERGE_SUGGESTED must include version
- **Spec**: §4.1 (sams_write returns)
- **Discovered**: CP-002.08 / Assessment 2
- **Trap**: Returning similar_entry without the version field
- **Wrong**: `{ "similar_entry": { "entry_id": "...", "title": "...", "similarity": 0.87 } }`
- **Right**: `{ "similar_entry": { "entry_id": "...", "title": "...", "similarity": 0.87, "version": 3 } }`
- **Why**: Without version, the agent can't call sams_update (which requires version for optimistic locking) without a redundant sams_get_state call first. The spec's own design note says responses should include "sufficient context for an immediate merge/supersede decision."

### HM-02-007: TF-IDF auto-tags use fts5vocab in 'col' mode
- **Spec**: §4.2 Step 5
- **Discovered**: CP-007.10 + CP-008.2 / Assessments 6-7
- **Trap**: Using wrong fts5vocab mode or wrong column name
- **Wrong**: `CREATE VIRTUAL TABLE ... USING fts5vocab(state_entries_fts, 'instance')` or querying `cnt` column
- **Right**: `CREATE VIRTUAL TABLE state_entries_fts_vocab USING fts5vocab(state_entries_fts, 'col')` then query `doc` column for document frequency: `SELECT doc FROM state_entries_fts_vocab WHERE term = :term AND col = 'content'`
- **Why**: The IDF formula needs document frequency (how many entries contain the term). Only 'col' mode provides the `doc` column. 'instance' mode has `cnt` (total occurrences across all docs) which is term frequency, not document frequency.

### HM-02-008: compact_summary is system-generated, never agent-provided
- **Spec**: §4.2 Step 6, §4.3
- **Discovered**: CP-007.09 / Assessment 6
- **Trap**: Adding compact_summary as a tool input parameter
- **Wrong**: Accepting `compact_summary` in sams_write or sams_update inputSchema
- **Right**: System generates compact_summary via extractive summarization. Regenerated when content is modified via sams_update or sams_merge. Agents don't provide it.
- **Why**: Three inconsistent descriptions existed in the spec (always regenerate, only on significant change, part of AUDN). Consolidated: regeneration in §4.3 pipeline whenever content changes.

---

## Module 3: Scoring Pipeline

### HM-03-001: Injection uses base_score × content_gate — NOT RRF
- **Spec**: §6.2 (Design Note, L2301)
- **Discovered**: CP-005.11, CP-006.04 / Assessments 4-5
- **Trap**: Applying RRF fusion to the injection path
- **Wrong**: Computing RRF scores with K-constants for injection candidates
- **Right**: Injection (Mode 1) uses: `base_score = raw_base_score × content_gate × effective_confidence × status_multiplier × phase_boost`. RRF is for `sams_search` (Mode 3) ONLY, and there only in the retained R0+F pipeline and its L1 form; the default B2c search uses CC scoring (HM-03-014).
- **Why**: GPT 5.4 in Assessment 3 mistakenly applied search-path RRF to injection — this was a confusable concept that even skilled agents got wrong. Two Appendix B references still said "RRF calibration applies to injection" after CP-005.11 and had to be fixed again in CP-006.04.

### HM-03-002: base_score has ONE canonical definition — includes phase_boost
- **Spec**: §6.2 (Phase-Aware Scoring Boost)
- **Discovered**: CP-002.06 / Assessment 2
- **Trap**: Using the incomplete base_score formula that omits phase_boost
- **Wrong**: `base_score = raw_base_score × content_gate × effective_confidence × status_multiplier` (missing phase_boost)
- **Right**: `base_score = raw_base_score × content_gate × effective_confidence × status_multiplier × phase_boost` (canonical, at §6.2 Phase-Aware Scoring Boost)
- **Why**: The spec had two definitions — an early one without phase_boost and the canonical one with it. The early definition was replaced with a forward reference in CP-002.06.

### HM-03-003: Content gate uses sigmoid, not linear cosine
- **Spec**: §6.2 (Content Gating)
- **Discovered**: CP-010.01 / Assessment 7 deep design
- **Trap**: Using raw cosine similarity as a linear multiplicative factor
- **Wrong**: `content_gate = MAX(cosine_sim, floor)` — linear, over-discriminates in noisy 0.3-0.6 range
- **Right**: `sigmoid_gate(x) = 1.0 / (1.0 + EXP(-CONTENT_GATE_STEEPNESS * (x - CONTENT_GATE_CENTER)))` then `content_gate = MAX(sigmoid_gate(cosine_sim), floor)` with CENTER=0.35, STEEPNESS=12.0
- **Why**: Linear content_gate produced a 22% score difference between 0.45 and 0.55 cosine similarity — disproportionate for a signal that noisy. Sigmoid treats it as a relevance gate with smooth transitions.

### HM-03-004: No foundational bypass of the search-path gatekeeper
- **Spec**: §5.2 Step 5, §6.2
- **Discovered**: CP-002.04 / Assessment 2 (bypass added); CP-030.04 (bypass removed from code); CP-stm-080 (this entry corrected)
- **Trap**: Exempting foundational entries from the relevance gatekeeper on the search path
- **Wrong**: `... AND foundational = 0: EXCLUDE` — lets foundational entries appear with unattenuated scores regardless of query relevance
- **Right**: `IF (semantic_sim IS NULL OR semantic_sim < T) AND keyword_match = 0 AND trigger_match = 0: EXCLUDE` for every entry, foundational included; `semantic_sim` is the true cosine `1 − d²/2` from vec0's L2 distance, T = 0.57 (nomic-embed-text-v1.5, query as written; evidence `Artifacts_Agents/evidence/cp080/CP-stm-080-calibration-evidence.md`)
- **Why**: Search applies no content_gate, so nothing would attenuate a bypassed entry. The injection path has no gatekeeper at all: there the content_gate floor (0.40) attenuates foundational entries instead of excluding them.

### HM-03-005: Content gate foundational floor is 0.40, default floor is 0.10
- **Spec**: §6.2 (Content Gating), Appendix B
- **Discovered**: CP-001.02 / Assessment 1
- **Trap**: Applying the same floor to all entries
- **Wrong**: `content_gate = MAX(sigmoid_gate(cosine_sim), 0.10)` for all entries
- **Right**: `content_gate = foundational ? MAX(sigmoid, 0.40) : MAX(sigmoid, 0.10)`
- **Why**: GPT 5.4 proved a case theory (raw_base_score 0.994) dropped to #6 because cosine similarity with "prepare for depositions" was only 0.28. Without the foundational floor, structurally critical entries are crushed by low topical match.

### HM-03-006: Hybrid decay — sessions primary, calendar secondary
- **Spec**: §7.4 (Accessibility Dynamics)
- **Discovered**: CP-001.03 / Assessment 1 (unanimous)
- **Trap**: Using pure calendar-time Ebbinghaus decay
- **Wrong**: `retrieval_strength = exp(-days_since / stability)` — calendar days only
- **Right**: `effective_distance = W_SESSION × session_distance + W_CALENDAR × LN(1 + days)` then `retrieval_strength = MAX(0.05, EXP(-effective_distance / stability))` with W_SESSION=1.0, W_CALENDAR=0.3. In search's importance list (`buildSearchCTE`) clamp the complete effective distance - the whole session-plus-calendar `CASE`, every branch - first: `EXP(-MAX(0, effective_distance) / stability)`, at most 1, because cross-project writes stored session indices above the target's counter, which can make the combined distance negative so that the unclamped value grows without bound (CP-stm-081 C9). Calendar aging can turn such an entry's distance positive, and its strength below 1, before the counter passes the stored index. Mode 1 (`buildScoringCTE`) is unclamped; CP-stm-085 bounds its own.
- **Why**: Agents don't forget continuously like humans — context loss is discrete at session boundaries. A weekend with no sessions doesn't degrade state. Calendar time matters secondarily (deadlines, project phases).

### HM-03-007: Stability uses avg_session_gap, not avg_useful_spacing_days
- **Spec**: §7.4 (Stability computation)
- **Discovered**: CP-001.03 / Assessment 1
- **Trap**: Using calendar-day spacing for stability computation
- **Wrong**: `TANH(MIN(avg_useful_spacing_days, 60) / 7)` — old formula
- **Right**: `TANH(MIN(avg_session_gap, 10) / 3.0)` — session-based spacing with SPACING_NORMALIZATION=3.0
- **Why**: Stability parameters are in session-distance units, not day units. STABILITY_BASE=8.0 (not 20.0), STABILITY_MIN=3.0 (not 14.0), STABILITY_MAX=100.0 (not 365.0).

### HM-03-008: avg_session_gap intra-session guard
- **Spec**: §7.4 (spacing maintenance)
- **Discovered**: CP-001.03 / Assessment 1
- **Trap**: Updating avg_session_gap on every useful access regardless of session
- **Wrong**: Always computing session_gap and updating avg_session_gap
- **Right**: Only update when `current_session_index > last_useful_accessed_session_index`. If same session: update access_utility_sum but NOT spacing/session_index.
- **Why**: Without this guard, multiple useful accesses within the same session produce session_gap=0, dragging avg_session_gap toward zero and destroying the spacing bonus.

### HM-03-009: Subject Halo uses dynamic RS, dampening at >= 7
- **Spec**: §6.2 (Subject Halo)
- **Discovered**: CP-001.05, CP-002.11 / Assessments 1-2
- **Trap**: Using static Halo blend ratio or wrong threshold
- **Wrong**: Always using β=0.30, or dampening at `> 8` (misses the 7-entry case)
- **Right**: `effective_beta = subject_entry_count >= 7 ? 0.15 : 0.30` then `blended_RS = (1-effective_beta) × entry_RS + effective_beta × max_subject_RS`. Subject Halo CTE must include `COUNT(*) AS subject_entry_count`.
- **Why**: GPT proved Halo leakage with 7 entries sharing `case-main`. The original threshold of `> 8` didn't catch the exact scenario that proved the problem. Changed to `>= 7` in CP-002.11.

### HM-03-010: Laplace-smoothed confidence everywhere — including activation
- **Spec**: §6.2, §5.2, §6.11.2
- **Discovered**: CP-002.09 / Assessment 2
- **Trap**: Using raw confidence instead of Laplace-smoothed effective_confidence
- **Wrong**: `effective_activation = activation_score × confidence × status_multiplier`
- **Right**: `effective_confidence = 0.95 × confidence + 0.025` then `effective_activation = activation_score × effective_confidence × status_multiplier`. Bounds: [0.025, 0.975].
- **Why**: Laplace smoothing prevents zero-confidence entries from having zero activation (floor 0.025) and prevents certainty (cap 0.975). No exemptions anywhere — including activation scoring.

### HM-03-011: Phase matching uses json_each, not LIKE substring
- **Spec**: §6.2 (phase_boost CTE; *Search-path phase match*)
- **Discovered**: CP-005.12 / Assessment 4
- **Trap**: Using SQL LIKE for phase matching against tags JSON array
- **Wrong**: `sc.tags LIKE '%' || :current_phase || '%'` — 'act' matches 'active_context', 'contract', etc.
- **Right**: `EXISTS (SELECT 1 FROM json_each(sc.tags) jt WHERE jt.value = :current_phase) OR sc.section = :current_phase OR sc.section LIKE :current_phase || '/%'` (Mode 1, unchanged). The search path (CP-stm-081) first requires a phase that is not blank after trimming, then: `CASE WHEN json_valid(sc.tags) THEN CASE WHEN json_type(sc.tags) = 'array' THEN EXISTS (SELECT 1 FROM json_each(sc.tags) jt WHERE jt.type = 'text' AND jt.value = $current_phase COLLATE BINARY) ELSE 0 END ELSE 0 END OR sc.section = $current_phase COLLATE BINARY OR instr(sc.section, $current_phase || '/') = 1`; `searchPhaseBoost` mirrors it for the breakdown.
- **Why**: Tags is a JSON array column. Substring matching produces false positives. Must use exact JSON element match via `json_each()`. In the search path, `json_each()` over malformed tags would raise an error rather than miss, and `LIKE` treats `%` and `_` in a phase as wildcards and ignores ASCII case; the guard lets a corrupt tag value give no tag match without hiding a matching section, and compares the phase literally.

### HM-03-012: Deterministic tie-breaking in ALL sort surfaces
- **Spec**: §6.2
- **Discovered**: CP-006.06, CP-007.06 / Assessments 5-6
- **Trap**: Omitting tie-breaking from SQL ORDER BY clauses
- **Wrong**: `ORDER BY base_score DESC` — non-deterministic when scores are equal
- **Right**: Own state ranking uses `ORDER BY base_score DESC, modified_at DESC, entry_id ASC` (search uses final score); own file ties keep insertion order. Cross-project query pages merge by each project's final score DESC, then scope position, then its own row order. Cross-project metadata pages use `modified_at DESC`, project ID, entry ID (CP-stm-083 C4), stripping the timestamp sort key before return.
- **Why**: Different sorts preserve different contracts. Replacing scope-position ties with project-ID ties changes the caller's named-query order; project-first blank-query sorting hides newer remote state. CP-006/007 established deterministic ties; CP-stm-083 defines their cross-project forms.

### HM-03-014: The default search is B2c, not R0+F RRF (CP-stm-087)
- **Spec**: CP-stm-087 Part B; production design BD1-BD10; formula concordance *final_score (B2c search)*
- **Trap**: Reading the R0+F search formulas (importance list, K constants, RRF, +0.1 storage strength on retrieval) as the shipped default.
- **Wrong**: Adding an importance list or RRF credit to B2c; treating coverage as an admission leg; expecting `fts_contribution`/`vector_contribution` in B2c breakdowns; expecting `storage_strength` to rise on retrieval (L2 removed that write for b2c/l1 releases).
- **Right**: `SEARCH_RANKING_FAMILY` (`src/constants.ts`) selects b2c, l1 or r0f at build time; only the private test seam `tuning.family` overrides it per call, and any legacy R0 tuning hook keeps R0. B2c: exhaustive gathering, `(0.5 s + 0.5 coverage) x preferences^0.5`, admission by cosine >= 0.57, FTS match or trigger.
- **Why**: The family is a release property chosen by the final test; R0 stays compiled for rollback, the r0f option and the L1 fallback.

### HM-03-015: Word-match index freshness comes from SQL markers only
- **Spec**: production design BD1/BD2/BD4
- **Trap**: Trusting postings for a row whose text changed, or adding search-path writes to repair them.
- **Wrong**: Reading postings of a dirty row; draining backlog inside a search or a writer; caching tokens across requests; assuming "ready" proves freedom from a dropped-and-identically-recreated hook.
- **Right**: Three NOT EXISTS marker hooks (INSERT, DELETE, UPDATE OF id/title/content/section/tags/triggers with NULL-safe comparison) mark rows in `search_cov_dirty`. Search excludes dirty rows' postings and tokenizes them per query (hybrid), so output equals exact uncached coverage. Writers S02/S04 (text actually changed)/S08/S09 maintain only their own row, in a savepoint. The guard checks four stores, format/tokenizer and the three hooks' exact SQL; anything else is exact uncached B2c. `--verify-search-coverage` is the oracle for the accepted drop/edit/recreate residual.
- **Why**: Old-build windows keep writing; markers make their writes cost latency, not exactness.

### HM-03-016: B2c's IDF population ignores request filters
- **Spec**: formula concordance *IDF population (B2c)*
- **Trap**: Computing N and df over the filtered or archive-including request rows.
- **Wrong**: `entryFilterSql(input)` for P; counting retired rows returned by `include_archived`.
- **Right**: P = current active rows at call time (`entryFilterSql({})`), the request's rows only when it has no filter and no archive inclusion. Dirty P-only rows add df; retired R-only rows get coverage without entering P.
- **Why**: Coverage weights must not change with a caller's filter choice; the frozen kernel defines them over the project.

### HM-03-017: No full index work on an OpenCode server thread
- **Spec**: director ruling 3; production design BD5/BD6
- **Trap**: Building, reinstalling or draining the word-match index from startup, a tool, maintenance or a timer.
- **Wrong**: Calling `drainCoverageBatch` or `installSearchCoverage` from plugin code; reinstalling a partial stamped store at startup.
- **Right**: Only the external CLI (`scripts/apply-migrations.ts --build/--verify/--reinstall/--disable/--reactivate/--uninstall-search-coverage`, via `lifecycle/coverage-maintenance-job.ts`) does full work, with a terminal stamp, bounded batches and one 50 ms lock attempt each. Migration 15 (b2c only) installs hooks and marks every row pending without tokenizing. Backup copies keep hooks and intent and mark every row pending. `tests/static/cp087-full-work-reachability.test.ts` pins the import closure.
- **Why**: Bulk tokenization on the server thread blocks every window's foreground; until built, search is exact and slower, and `sams_status` reports it.

### HM-03-018: L1 fallback only for genuine acquisition failure
- **Spec**: production design §2, §4.1
- **Trap**: Switching families when the coverage store is missing, or embedding twice on fallback.
- **Wrong**: L1 for a needs-build index; a second provider call; keeping partial exhaustive outcomes.
- **Right**: Store problems keep B2c on exact uncached coverage. Embedding, FTS or vector acquisition failure clears partial outcomes and runs frozen L1 with the settled vector; the observation records `fallback`.
- **Why**: Ranking exactness is a property of the family; the fallback is for when the family cannot run at all.

### HM-03-019: A2 observations record facts, never inferred returns or use
- **Spec**: CP-stm-087 §2 Part A2; production design §3, BD7, BD10
- **Trap**: Recording a fetch as visibly returned when it partly failed, or writing observations in a way that delays or changes the tool's output.
- **Wrong**: `returned_visible: true` for an errored or truncated fetch (gate (g) M1); appending inside a caller's transaction; waiting on the write lock; changing the caller's busy timeout.
- **Right**: One caller-home event per accepted `sams_search`/`sams_get_state`, after the output. `returned_visible` is true only when every requested ID was returned in an untruncated native output; partial, failed, misaligned or bridge fetches are `unknown`, and an error response (including a serialization failure after a successful read) is `failed`, never a return; a search whose response errored keeps its page only as `undelivered_page`. Every observation computation (site, request, output-size serialization, payload, append) runs inside `observeNonfatally`; a failure there is a counted `prepare:<code>` loss and never changes the tool result. Appends use the caller's write connection with one zero-wait `BEGIN IMMEDIATE`; busy, open-transaction or failure is a counted, content-free loss shown in `sams_status`. Roots come only from complete host-parent evidence (64 hops). `search_fetch_routes` joins possible listings; it proves neither use nor cause.
- **Why**: These are unique historical facts; a fictitious return or a slowed search would corrupt both the record and the work it records.

### HM-03-013: Cross-project merge — score-based, NOT second RRF
- **Spec**: §5.4 step 3 (merge contract)
- **Discovered**: CP-006.07 / Assessment 5; CP-stm-083 supersedes CP-stm-081 C4's transitional remote keyword contract
- **Trap**: Re-fusing project lists, retaining a remote discount, or borrowing the caller's state-scoring clock/configuration.
- **Wrong**: A second RRF; a home-score boost or remote × 0.75; target importance calculated at the caller's session counter; a cached writable/migrating target opener on the search path.
- **Right**: Shared scope precedence for state/files; every scoped project runs its own applicable pipeline. Other projects use a per-call read-only connection (not `openTargetDb`); home uses its ordinary supplied connection and caller's context. State targets use their stored session counter, phase and decay settings. Merge top N by own final score, position, native order, without rescaling. File sync stays keyword-only; async embeds once for every selected project. `sources` distinguishes absent/mismatched vectors, failed lists and unread projects; roots are supplied, not guessed.
- **Why**: Own-pipeline equality is checkable, while corpus-relative scores are not proven comparable relevance measures. The provisional merge may exclude a scoped project's rows; `sources` records the search, never an absence proof. The caller's session clock is not a target-project clock.

---

## Module 4: Read Tools & Search

### HM-04-001: Mode-1 context assembly — three-contract separation
- **Spec**: §5.1 (three-contract separation)
- **Discovered**: CP-005.09 / Assessment 4; names corrected by CP-070
- **Trap**: Wrapping structured context returns in `<sams:state>` XML markers
- **Wrong**: The `sams_get_context` contract returns JSON wrapped in `<sams:state>` markers
- **Right**: Three contracts: (A) The tool-boundary contract returns clean JSON — no XML. (B) Core `getContext()` returns the same structured data. (C) `MessageHandler.formatInjectionPayload()` converts that data to markdown, wraps it in `<sams:state>`, and prepends it to the message array. Only Contract C does XML wrapping.
- **Why**: Wrapping structured returns in XML would break every transport-neutral caller of the core contract — SAMS Core itself, the retained in-process MCP definition-scaffold handler, and manual tests. No deployed transport consumes it today.

### HM-04-002: Tool returns are JSON at the API boundary
- **Spec**: §5.1 (Tool return contracts)
- **Discovered**: CP-005.17 / Assessment 4; corrected by CP-070
- **Trap**: Inventing a `<sams:retrieved>` envelope at any layer
- **Wrong**: A tool implementation, plugin layer, or harness applies `<sams:retrieved>` wrapping to search/get results
- **Right**: `sams_search` and `sams_get_state` return clean JSON and remain ordinary tool outputs in conversation context. No layer emits `<sams:retrieved>`; SAMS neither applies nor requires an envelope for retrieval results. The native `sams_search` text lays that JSON out with every member except `results` first and one result per line (`plugin/search-output.ts`, CP-stm-081 C8), so OpenCode's whole-line preview of a long output keeps the counts and leading results; the parsed value is unchanged, and the MCP bridge returns the object.
- **Why**: The envelope never existed in production. Retrieval results are the agent's chosen working material, managed by their value to the work ahead rather than by their SAMS origin.

### HM-04-003: FTS5 query sanitization is MUST, not SHOULD
- **Spec**: §6.11.1, §5.2
- **Discovered**: CP-005.19, CP-006.08 / Assessments 4-5
- **Trap**: Passing raw user text to FTS5 queries without sanitization
- **Wrong**: `WHERE state_entries_fts MATCH :raw_user_query` — mismatched quotes or reserved keywords crash FTS5
- **Right**: (1) Strip FTS5 control characters: `*`, `"`, `'`, `^`, `(`, `)`, `[`, `]`. (2) Remove standalone operator keywords: AND, OR, NOT, NEAR (case-insensitive, word-boundary). (3) Split on whitespace, remove stop words, join with OR.
- **Why**: FTS5 parser crashes on mismatched quotes or reserved keywords in user text. Severity elevated from SHOULD to MUST in CP-006.08.

### HM-04-004: RETIRED by CP-stm-080 — no query template ("HyDE")
- **Spec**: §5.2 step 2, §5.7
- **Discovered**: CP-005.13 / Assessment 4 (template added); retired by CP-stm-080
- **Status**: Retired. `sams_search` embeds the query as written with `embedQuery(query)`; the provider prepends the model's `search_query: ` prefix, which supplies the query/document asymmetry. The `query_expanded` output field is removed.
- **Trap**: Reintroducing a fixed template or LLM expansion around the query before embedding
- **Why**: The former fixed template (`"Relevant project state for query: " + query + ". Include decisions, ..."`) carried no query-specific content, pulled every query toward general overview entries and lifted unrelated queries into the similarity range of related ones (CP-stm-080 §2.4). Any reintroduction needs new evidence and a CP.

### HM-04-005: keyword_match is presence/absence, not a threshold
- **Spec**: §5.2 Step 5, §6.2
- **Discovered**: CP-007.11 / Assessment 6
- **Trap**: Treating keyword_match as a score with a cutoff value
- **Wrong**: `keyword_match = bm25_score > some_threshold`
- **Right**: `keyword_match = 1` if the entry appeared in FTS5 MATCH results, `0` otherwise. Presence flag regardless of BM25 magnitude.
- **Why**: The relevance gatekeeper condition `keyword_match = 0` means "not returned by FTS5 MATCH" — a binary test, not a score threshold.
- **Status (CP-stm-080)**: Unchanged — the keyword rule stays K0, presence in the keyword list.

### HM-04-006: sams_rate_retrieval is state-manager ONLY
- **Spec**: §2.5 (Tool Access Model), §5.1
- **Discovered**: CP-008.2 / Assessment 7
- **Trap**: Registering sams_rate_retrieval for all agents
- **Wrong**: Including sams_rate_retrieval in the tool set for non-state-manager agents
- **Right**: sams_rate_retrieval is a write tool, registered ONLY for state-manager. Other agents provide feedback via the `/sams-feedback` sub-skill (A2A message to state-manager with entry ID + rating).
- **Why**: 10 locations in the spec previously described agents calling sams_rate_retrieval directly, contradicting D34 (write tools = state-manager only) and D37 (holistic score via state-manager).

### HM-04-007: sams_rate_retrieval enum values must match DDL
- **Spec**: §5.1, §3.19
- **Discovered**: CP-002.05 / Assessment 2
- **Trap**: Using tool-side enum values that don't match the database CHECK constraint
- **Wrong**: `retrieval_mode: "injection"` or `"explicit"` — CHECK constraint violation
- **Right**: `retrieval_mode: "context" | "search" | "activation" | "direct_get"` — matches the retrieval_feedback table CHECK
- **Why**: The original tool enum had `injection`/`explicit`, but the table CHECK had `context`/`direct_get`. Any rating with the old values would fail.

### HM-04-008: A whole-query entry ID routes through resolveActiveStateEndpoint, never resolveEntryIds
- **Spec**: §5.2 (whole-query entry-ID address), §5.1 (result shape)
- **Discovered**: CP-stm-081 C2 (measured: `resolveEntryIds` rewrote foreign prefixes to the local project)
- **Trap**: Resolving a whole-query ID with `resolveEntryIds`, or treating any ID-looking text as an address
- **Wrong**: `resolveEntryIds(db, [query])` — it rewrites any non-UUID prefix to the local project's UUID, so `other-project:12` silently becomes local entry 12; matching IDs inside mixed text
- **Right**: Only a query matching `^\s*(["']?)([^\s:"']+):(\d+)\1\s*$` is an address. Route it through `resolveActiveStateEndpoint` (fails closed on missing, ambiguous, inactive-type or unavailable endpoints). Accept a remote endpoint only for a cross-project request whose remote scope includes that project. Check the request's filters with invalidated rows permitted. Return the one entry (`score: 1`, `total_matches: 1`, no breakdown, no fan-out); in every other case continue with the ordinary search, unchanged.
- **Why**: Resolving a foreign prefix to a different project's entry (what `resolveEntryIds` does) returns the wrong entry under the ID asked for: a silent wrong answer. Falling through to the ordinary search when the ID does not resolve, is out of scope or fails the filters is intended; a caller tells the two apart by the returned `entry_id`.

### HM-04-009: superseded_by is the current replacement, determined or omitted
- **Spec**: §5.1 (status fields)
- **Discovered**: CP-stm-081 C5
- **Trap**: Reporting the immediate successor, counting a supersede's two links as two successors, following derivation lineage, or guessing a tip
- **Wrong**: `superseded_by = (SELECT entry_id FROM state_entries WHERE supersedes_id = :id)`; using every `state_lineage` row as a replacement; returning a tip that is invalidated or of an inactive type
- **Right**: Walk forward: the replacement is the entry whose `supersedes_id` names the current one; only when there is none, the synthesized entry of the merge that invalidated it (lineage source row plus the merge's audit record). Stop at an entry with no replacement and report it only if it is valid, of an active type and not the start. Omit the field on more than one distinct replacement, a revisit, or a dead end. Walk in the result's home database. The fields describe the stored row, also under the replay hook's `asOf`.
- **Why**: Agents use `superseded_by` to decide which entry to read next; a wrong or stale tip sends them to superseded understanding, and absence must keep meaning "not determined".

---

## Module 5: Injection System

### HM-05-001: Partitioned budget — SQL provides ranking, app code fills budget
- **Spec**: §6.4, §6.5 Steps 8-9
- **Discovered**: CP-002.01 / Assessment 2 (CRITICAL — convergent GPT+Gemini)
- **Trap**: Implementing partitioned budget fill in pure SQL
- **Wrong**: Single SQL query with `WHERE cumulative_tokens <= :remaining_tokens` — no partitioning
- **Right**: SQL returns global ranking by relevance_score DESC. Application code: (1) split candidates into phase-matching and non-matching, (2) fill phase partition (40% budget) with MMR, (3) fill general partition (60% + rollover) with remaining candidates and MMR.
- **Why**: The spec had contradictory SQL vs prose — SQL did single global fill, prose described 2-partition. Fixed: SQL = ranking only, app code = budget fill with partitioning.

### HM-05-002: MMR runs per-partition, NOT globally
- **Spec**: §6.5 Steps 8-9
- **Discovered**: CP-002.07 / Assessment 2
- **Trap**: Running MMR on the full candidate pool before partitioning
- **Wrong**: Global MMR → then partition into phase/general → fill budget
- **Right**: Partition first → MMR within each partition during fill
- **Why**: Global MMR could remove a current_phase entry because it's "similar" to a general entry, defeating the partition's purpose of guaranteeing phase representation.

### HM-05-003: MMR eligibility — ALL candidates must have embeddings
- **Spec**: §6.4 (MMR eligibility rules)
- **Discovered**: CP-005.14 / Assessment 4
- **Trap**: Running MMR when some candidates lack embeddings
- **Wrong**: Substituting lexical similarity (Jaccard) for missing embeddings, or skipping individual entries
- **Right**: MMR runs ONLY when ALL candidates AND seeds have non-null embeddings. If any lack an embedding: skip MMR for that partition entirely, use `greedy_fill(candidates, budget)` ordered by relevance_score DESC.
- **Why**: Cosine and lexical similarity have different quality characteristics — mixing them produces incoherent diversity behavior.

### HM-05-004: Subject-level dampening during budget fill
- **Spec**: §6.4/§6.5
- **Discovered**: CP-010.04 / Assessment 7 deep design
- **Trap**: Allowing one subject to monopolize the injection budget
- **Wrong**: No per-subject cap during budget fill — 5 entries about "Associate-Opus" with diverse embeddings all get selected
- **Right**: After MMR, during budget fill: 1st and 2nd entry per subject are unpenalized. 3rd: 0.7× effective_score. 4th: 0.49×. 5th: 0.34×. (`SUBJECT_DAMPENING_FACTOR = 0.7^(count-1)` for count ≥ 3)
- **Why**: MMR catches embedding-level similarity, but entries about the same subject can have very different embeddings (performance notes vs task history vs quality assessment). Subject dampening catches subject-level clustering.

### HM-05-005: Content gate rule 4 — no additional exclusion stage
- **Spec**: §6.2 (semantic availability rules)
- **Discovered**: CP-006.05 / Assessment 5
- **Trap**: Inventing a content_gate cutoff that excludes Tier 2 entries
- **Wrong**: `if (content_gate < 0.15) exclude(entry)` — invented threshold
- **Right**: Rules 1-3 attenuate candidates (floors apply) but NEVER remove them. Implementations MUST NOT invent a content_gate cutoff beyond the defined rules.
- **Why**: The original rule 4 said "bypass if all excluded" — but with floors (1.0, 0.40, 0.10), no entry ever gets 0.0. The rule was unreachable and invited implementers to invent hidden cutoffs.

### HM-05-006: Post-compaction injection_log cleanup
- **Spec**: §2.7 (post-compaction), §6.11.3
- **Discovered**: CP-010.05 / Assessment 7 deep design
- **Trap**: Not resetting injection_log on compaction, causing stale awareness gate
- **Wrong**: Compaction occurs but old injection_log entries still have `still_in_context = 1` — awareness gate blocks legitimate re-activations
- **Right**: When post-compaction re-injection fires: (1) `UPDATE injection_log SET still_in_context = 0 WHERE session_id = :current_session_id`. (2) Re-run Mode 1 pipeline. (3) New injection_log entries get still_in_context = 1. (4) Old Mode 2 entries become re-eligible for activation.
- **Why**: Without cleanup, the awareness gate becomes progressively stale across compactions — entries marked "in context" that are not.

### HM-05-007: 20-turn still_in_context reset is REMOVED
- **Spec**: §6.7 (Reintroduction Tracking)
- **Discovered**: CP-009.08 / Assessment 7
- **Trap**: Implementing a turn-based countdown for still_in_context
- **Wrong**: `if (current_turn - injection_turn > 20) still_in_context = 0` — stale from old architecture
- **Right**: still_in_context is managed by the awareness gate: set to 1 on injection/notification, set to 0 on compaction (CP-010.05) or version change. No arbitrary turn counting.
- **Why**: Decision 38 replaced ALL rate-limiting parameters with awareness-gated architecture. The 20-turn heuristic was a leftover that directly contradicts D38.

### HM-05-008: Mode 2 is notification, not injection
- **Spec**: §6.1 (Mode 2 description)
- **Discovered**: CP-001 / Assessment 1 (M4)
- **Trap**: Injecting full entries into context on Mode 2 activation
- **Wrong**: Mode 2 loads full state entries into agent context
- **Right**: Mode 2 surfaces compact notification (~150 tokens): "SAMS detected 3 entries relevant to [topic]. Use sams_search to retrieve." Agent decides whether/when to retrieve via Mode 3.
- **Why**: Mid-session injection interrupts active reasoning. Notification gives the agent control over when to pull full entries.

---

## Module 6: Activation Engine

### HM-06-001: Activation runs in messages.transform, not onMessage
- **Spec**: §6.11 (L2844–2848)
- **Discovered**: CP-005.07 / Assessment 4
- **Trap**: Using a `chat.message` hook for activation detection
- **Wrong**: Running activation in `chat.message` — fires AFTER message processing (one-turn lag)
- **Right**: Run activation in `experimental.chat.messages.transform` — fires BEFORE the LLM sees messages. Extract latest user message from message array, run stimulus detection, append notification to array.
- **Why**: Zero-lag activation: agent sees alerts in the same LLM call as the triggering message. `chat.message` would always be one turn behind.

### HM-06-002: Sliding window — last 5 user messages, not just latest
- **Spec**: §6.11.1 (Stimulus Detection)
- **Discovered**: CP-010.02 / Assessment 7 deep design
- **Trap**: Extracting FTS5 terms only from the latest user message
- **Wrong**: `terms = extractTerms(latestUserMessage)` — only current turn
- **Right**: Maintain in-memory `Map<turn, terms[]>` of last `ACTIVATION_KEYWORD_WINDOW=5` user messages. Union all terms for FTS5 query. Cap at ~100 retained terms. Only user-authored turns count.
- **Why**: After 15 turns of deposition discussion, a message like "Go ahead and draft the outline" has zero deposition keywords. Sliding window captures "what the conversation has been about."

### HM-06-003: Critical entry monitor runs BEFORE standard activation
- **Spec**: §6.11.0 (Critical Entry Monitor)
- **Discovered**: CP-010.03 / Assessment 7 deep design
- **Trap**: Not checking for recently-modified foundational entries
- **Wrong**: Only running FTS5/subject-match activation check
- **Right**: On each messages.transform, BEFORE standard activation: `SELECT ... FROM state_entries WHERE (foundational = 1 OR injection_priority = 'ALWAYS_LOADED') AND modified_at > :last_critical_check_at AND id NOT IN (:already_in_context_ids) AND invalid_at IS NULL`
- **Why**: Critical constraint changes in concurrent sessions are invisible unless the other session's message happens to keyword-match. Low frequency, HIGH severity — missing a filing deadline change is catastrophic in legal work.

### HM-06-004: Subject-match can't trigger in trigger mode — by design
- **Spec**: §6.11 (activation modes), Decision 46
- **Discovered**: CP-009.07 / Assessment 7 (ChatGPT arithmetic proof)
- **Trap**: Debugging why subject-only matches never fire in trigger mode
- **Wrong**: Assuming trigger mode bug when subject-match entries don't activate
- **Right**: This is by design. Max achievable score for subject-only in trigger mode: 0.35 × 0.65 = 0.2275, far below 0.65 threshold. Trigger mode is keyword-gated. Subject-driven activation requires semantic or hybrid mode.
- **Why**: ChatGPT proved arithmetically that `subject_weight(0.35) × match_quality(0.65) = 0.2275` — impossible to reach 0.65 threshold without keyword or semantic contribution.

### HM-06-005: Independent ANN search as candidate source
- **Spec**: §6.11.1 (semantic/hybrid modes)
- **Discovered**: CP-009.06 / Assessment 7
- **Trap**: Only using vec_state_entries to RE-SCORE candidates from FTS5
- **Wrong**: FTS5 → candidates → then cosine similarity only on those candidates
- **Right**: In semantic/hybrid modes, add Step 2b: ANN query over `vec_state_entries` (SEMANTIC_CANDIDATE_LIMIT=20), union with FTS5 and subject-match candidates before scoring.
- **Why**: Without independent ANN search, entries semantically relevant but with zero keyword overlap are unreachable — defeating the purpose of semantic/hybrid modes.

### HM-06-006: Activation awareness gate — not turn-based cooldown
- **Spec**: §6.11.3
- **Discovered**: CP-009.08 / Assessment 7 (D38 propagation failure)
- **Trap**: Implementing turn-based cooldowns for activation
- **Wrong**: `max_activations_per_session = 5`, `min_turns_between_activations = 3` — old architecture
- **Right**: Awareness gate: entries in injection_log with still_in_context=1 are locked out. Semantic novelty gate at 0.85 cosine threshold suppresses near-duplicates. Per-notification token budget (~300 tokens). Observation-only warning at 10 activations per session.
- **Why**: Decision 38 replaced ALL 4 parameters (session cap, turn gap, entry cap, cooldown) with awareness-gated architecture. Count-based limiting is arbitrary; information-gain gating is principled.

---

## Module 7: Lifecycle & Maintenance

### HM-07-001: No onSessionStart/onSessionEnd hooks exist
- **Spec**: §2.6 (Session Lifecycle Hooks)
- **Discovered**: CP-005.05 / Assessment 4 (CRITICAL — largest single change)
- **Trap**: Looking for or implementing onSessionStart/onSessionEnd lifecycle hooks
- **Wrong**: Registering `onSessionStart(session_id, project_path)` or `onSessionEnd(session_id)`
- **Right**: Register: `event` → `session.created`, `experimental.chat.messages.transform`, `chat.message`, `experimental.session.compacting`. Session end is inferred from new session.created or plugin shutdown.
- **Why**: The OpenCode Plugin API has entirely different hooks than the spec originally assumed. This was the highest-impact change in CP-005.

### HM-07-002: messages.transform is self-sufficient for session detection
- **Spec**: §2.7 (Implementation note — event ordering)
- **Discovered**: CP-006.02 / Assessment 5
- **Trap**: Relying on `session.created` event to complete before messages.transform fires
- **Wrong**: Assuming session initialization from event handler is done before messages.transform
- **Right**: messages.transform extracts session ID from `output.messages[0].info.sessionID`, compares to last known, handles transition inline. Event handler provides CONFIRMATION (idempotency-guarded).
- **Why**: The event hook is fire-and-forget async — it may not complete before the first messages.transform call.

### HM-07-003: Parallel sessions — per-session context Map
- **Spec**: §3.16 (Session Lifecycle)
- **Discovered**: CP-008.2 E-1 / Assessment 7
- **Trap**: Using a global `current_session_id` singleton variable
- **Wrong**: `let current_session_id = null` — switching between parallel sessions looks like new session transitions
- **Right**: `Map<session_id, SessionContext>` — per-session context. Detect new vs. existing by membership, not last-seen comparison.
- **Why**: D33 established that parallel sessions are real (OpenCode restarts, multiple projects). A singleton would misinterpret re-entering a known session as a new transition.

### HM-07-004: Session activity model — last_activity_at, not ended_at
- **Spec**: §3.16, Decision 33
- **Discovered**: CP-008 / User feedback session
- **Trap**: Finalizing sessions with ended_at and treating it as definitive
- **Wrong**: Setting ended_at when session "ends" and using it for scoring
- **Right**: Update `last_activity_at` on every SAMS operation. Sessions are never definitively "ended" — they're active or inactive (threshold: SESSION_INACTIVITY_THRESHOLD=4h). `ended_at` is only set on plugin shutdown (informational).
- **Why**: Parallel sessions, frequent OpenCode restarts, and resumable sessions make definitive end detection unreliable.

### HM-07-005: Orphan closure uses per-session bounds, not global function
- **Spec**: §3.16 (Crash recovery)
- **Discovered**: CP-007.05 / Assessment 6 (reverted CP-006.03)
- **Trap**: Using resolve_session_boundary() for orphan closure
- **Wrong**: `ended_at = resolve_session_boundary()` — returns global boundary, could set ended_at BEFORE the orphan's own started_at
- **Right**: `UPDATE sessions SET ended_at = COALESCE((SELECT MAX(injected_at) FROM injection_log WHERE session_id = sessions.id), datetime(started_at, '+1 hour')) WHERE ended_at IS NULL`
- **Why**: CP-006.03 changed orphan closure to use the global function. GPT caught this in Assessment 6 — if S1 closed at 09:00 and orphan S2 had activity until 10:43, the function returns 09:00, setting S2's ended_at before its started_at.

### HM-07-006: resolve_session_boundary() must be session-scoped
- **Spec**: §6.5 (canonical function)
- **Discovered**: CP-009.05 / Assessment 7
- **Trap**: Using global MAX(last_activity_at) for delta computation
- **Wrong**: `SELECT MAX(last_activity_at) FROM sessions` — picks up other active sessions
- **Right**: `SELECT last_activity_at FROM sessions WHERE session_id = :calling_session_id`. For session-less contexts (maintenance), use MAX with comment explaining global fallback.
- **Why**: With parallel sessions (D33), global MAX returns another session's timestamp. Session A's delta would miss updates if Session B was more recently active.

### HM-07-007: Maintenance is deterministic modulo, not probabilistic
- **Spec**: §7.6.1 (Tier 1 Maintenance)
- **Discovered**: CP-005.15 / Assessment 4
- **Trap**: Using random probability for maintenance triggers
- **Wrong**: `if (Math.random() < 0.05) runMaintenance()` — probabilistic
- **Right**: `if (current_session_index % MAINTENANCE_INTERVAL == 0) runMaintenance()` — deterministic. Same session counter = same decision. MAINTENANCE_INTERVAL=20.
- **Why**: Determinism enables reproducibility and testing. Budget: 200ms max. Skip remaining tasks if exceeded.

### HM-07-008: Protection window is 48 hours from creation
- **Spec**: §4.7, Decision 42
- **Discovered**: CP-008.2 / Assessment 7
- **Trap**: Using session-boundary language or short time windows for merge protection
- **Wrong**: "1 session boundary or 4 hours" — old language
- **Right**: 48 hours from entry creation. No session-boundary language (D33: boundaries not definitively determinable). `preserve_until` handles explicit longer protection.
- **Why**: 4h too short (overnight gap). 7 days too long (fragmentation). 48h covers next-day continuation.

---

## Module 8: Plugin Integration

### HM-08-001: Plugin hooks are experimental and may change
- **Spec**: §2.7 (Hook Stability Note)
- **Discovered**: CP-005.05D / Assessment 4
- **Trap**: Building Mode 1/2 exclusively on experimental hooks with no fallback
- **Wrong**: Assuming `experimental.chat.messages.transform` will always exist
- **Right**: Build fallback: if hooks are removed, SAMS falls back to agent-directed retrieval through the deployed `sams_search` and `sams_get_state` tools. Core tools and storage are hook-independent, and no MCP route is available as an alternative.
- **Why**: Hooks marked `experimental` may be removed. Mode 3 (agent-directed) is unaffected. SAMS degrades to explicit-retrieval-only, which is still functional.

### HM-08-002: Idempotency — check for existing injection before adding
- **Spec**: §2.6 (Idempotency requirement)
- **Discovered**: CP-005.05 / Assessment 4
- **Trap**: Injecting SAMS state on every messages.transform call
- **Wrong**: Always prepending injection payload to messages
- **Right**: Check for existing `<sams:state` markers in message array OR maintain in-memory `session_injected` flag. Only inject on first call per session.
- **Why**: messages.transform fires on EVERY LLM call. Without idempotency, state is injected repeatedly, consuming context budget.

### HM-08-003: Write attribution — on_behalf_of is primary for writes
- **Spec**: §2.7 (Session Tree Detection), Decision 45
- **Discovered**: CP-009.04 / Assessment 7 (ChatGPT)
- **Trap**: Expecting session tree auto-detection to handle write attribution
- **Wrong**: Relying on `tool.execute.after` to provide correct write attribution — it fires AFTER task completion, but writes happen DURING execution
- **Right**: Two domains: (1) Session metadata (delegation_events, paths): auto-detected from hook — primary. (2) Write attribution (actor_type, actor_id, session_id on state_entries): `on_behalf_of_*` parameters — primary. Sub-skills MANDATE inclusion.
- **Why**: State-manager commits writes DURING execution, before the session tree knows the parent-child relationship. All writes would be attributed to state-manager's own session without on_behalf_of_*.

### HM-08-004: delegation_events — plugin creates, state-manager enriches
- **Spec**: §3.18, Decisions 39-40
- **Discovered**: CP-008.2 E-3 / Assessment 7
- **Trap**: Giving agents INSERT access to delegation_events
- **Wrong**: Agents INSERT delegation_events rows (self-reporting)
- **Right**: Plugin auto-creates rows from `tool.execute.after` hook data (D40). State-manager has UPDATE-only access on enrichment columns (quality_score, quality_label, context_package_type, output_mode). No INSERT for any agent.
- **Why**: System-recorded data from hooks is more reliable than agent self-reporting.

### HM-08-005: Mode 2 default for all non-Fresh subagents
- **Spec**: §6.1, Decision 36
- **Discovered**: CP-008.2 E-2 / Assessment 7
- **Trap**: Only enabling Mode 2 activation for the primary agent
- **Wrong**: "Mode 2 operates for the primary agent and user-configured subagents"
- **Right**: Mode 2 operates for the primary agent AND all non-Fresh subagents (D36). Fresh-perspective agents receive Mode 1 only.
- **Why**: D36 says all subagents except Fresh get injection identical to primary agents. Mode 2 should be default for all.

### HM-08-006: Model download must not block plugin initialization
- **Spec**: §2.7 (Model download)
- **Discovered**: CP-005.04 / Assessment 4
- **Trap**: Blocking session start while downloading the embedding model
- **Wrong**: `await downloadModel()` in plugin init — blocks for minutes on first use
- **Right**: Background download, immediately set `embedding_available = false`, log notification "~137MB q8 model downloading", operate in FTS5-only mode until download completes, then set `embedding_available = true`.
- **Why**: First-use download (~137MB) would block the user's first session for minutes. Cache at `{DTD_ROOT}/.sams/cache/models/`.

---

## Module 9: Bootstrap & Migration

### HM-09-001: Cold start returns JSON, not bare string
- **Spec**: §6.6 (Cold Start Handling)
- **Discovered**: CP-005.16 / Assessment 4
- **Trap**: Returning a bare string message for cold start
- **Wrong**: `return "New project: [name]. Bootstrapped from [N] artifacts."`
- **Right**: Return JSON with `metadata.cold_start = true`, `delta_summary = null`, `metadata.bootstrap_message = "New project: [name]. Bootstrapped from [N] artifacts."` — preserve standard JSON contract
- **Why**: All other sams_get_context paths return structured JSON. A bare string violates the contract and breaks consumers expecting consistent shape.

### HM-09-002: Pre-migration entries use calendar-day fallback for session distance
- **Spec**: §7.4 (Accessibility Dynamics, fallback path)
- **Discovered**: CP-001.03 / Assessment 1
- **Trap**: Crashing on null session tracking columns for pre-migration entries
- **Wrong**: Assuming last_useful_accessed_session_index and created_session_index are always non-null
- **Right**: Fallback path: `estimated_sessions_since_access = CEIL(days_since_access / session_estimate_days_per_session)` with default 1 session per day. Apply same hybrid formula with estimated values.
- **Why**: Entries migrated from markdown state files have no session tracking data. The fallback converts calendar distance to estimated session distance.

---

## Cross-Module Hazards

### HM-XM-001: preserve_until blocks SAMS merge ONLY
- **Spec**: §4.7, §7.8
- **Discovered**: CP-008.1, CP-008.2 / Assessment 7; scope corrected by CP-070
- **Trap**: Extending preserve_until beyond SAMS merge to any other operation
- **Wrong**: "Protected entries are excluded from merge and other write operations"
- **Right**: "Protected entries are excluded from SAMS merge operations." `preserve_until` is a SAMS-internal merge-protection concept and governs nothing outside `sams_merge` eligibility.
- **Why**: This boundary error was found at 3 locations in the spec. Widening `preserve_until` past merge produces incorrect blocking behavior.

### HM-XM-002: Naming discipline — SAMS-internal synthesis is `merge`
- **Spec**: §4.7, Decision 30
- **Discovered**: CP-008.1 / Assessment 7 (35 corrections); scope corrected by CP-070
- **Trap**: Calling SAMS's internal entry synthesis "consolidation"
- **Wrong**: Using "consolidation" to describe SAMS's internal entry synthesis
- **Right**: **Merge** = SAMS-internal entry synthesis (`sams_merge`). The Merge-Eligible Escalation Model (not Consolidation-Eligible). "Consolidation" is a retired ICM-era concept with no producer; §4.6 survives only as a retired compatibility anchor.
- **Why**: CP-008.1 found and corrected 35 instances of this naming collision. The vocabulary discipline keeps it from returning even though the retired concept no longer has an active counterpart.

### HM-XM-003: SAMS markers are presentation, not ICM protection
- **Spec**: §6.8 (SAMS Presentation Markers and ICM Boundary)
- **Discovered**: CP-008.2 B7 / Assessment 7; corrected by CP-070
- **Trap**: Treating SAMS markers as ICM protection markers, or inventing a third marker type to protect
- **Wrong**: "All three marker types are protected from ALL ICM management tools"
- **Right**: `<sams:state>` and `<sams:activation>` are `role:'user'` message text created by SAMS's message-transform hook, not tool outputs, so neither enters ICM's `<manageable-outputs>` list. Session-start state is replayed or recomputed across turns; activation notices are delivered when SAMS emits them. `sams_search` and `sams_get_state` results are ordinary tool outputs, and no `<sams:retrieved>` envelope is emitted at any layer.
- **Why**: ICM has no SAMS marker awareness. Injection invisibility follows from representation and hook ordering, not from marker enforcement, and a SAMS document cannot establish an invariant inside another system.

### HM-XM-004: sams_sql Layer 3 UPDATE targets — multiple tables
- **Spec**: §5.1 (sams_sql write governance)
- **Discovered**: CP-009.09 / Assessment 7
- **Trap**: Only allowing UPDATE on project_meta.value
- **Wrong**: "UPDATE is allowed for project_meta.value column only"
- **Right**: UPDATE allowed for: (1) `project_meta.value` column, (2) `delegation_events` enrichment columns: `agent_name`, `output_mode`, `agent_role_type`. All other UPDATE operations rejected.
- **Why**: CP-008.2 added delegation_events enrichment authorization but didn't update the Layer 3 restriction. Classic propagation failure.

### HM-XM-005: Co-activation data collected in Phase 1, scoring boost DEFERRED
- **Spec**: §3.12, §7.5.1
- **Discovered**: CP-001.07 / Assessment 1
- **Trap**: Implementing co-activation scoring boost in Phase 1
- **Wrong**: Adding `coactivation_boost` to the scoring formula or CTE
- **Right**: `coactivation_pairs` table and data collection remain active. `related_entries` metadata exposed in sams_get_state. But the scoring boost formula is deferred to Phase 2.
- **Why**: Maximum boost (~0.005) is negligible in the compressed RRF space. The multi-join overhead isn't justified for Phase 1.

### HM-XM-006: Stub files are compilation aids, not interface authority
- **Spec**: Orchestration plan (contract governance)
- **Discovered**: Orchestration planning session
- **Trap**: Treating stub implementations as the definitive interface specification
- **Wrong**: "The stub says X, so my implementation does X" — even when the spec says something different
- **Right**: The SPEC is always the authority. Stubs exist to make TypeScript compile across module boundaries. If a stub contradicts the spec, the spec wins.
- **Why**: With parallel implementation by multiple agents, stubs enable compilation but may drift from spec as understanding deepens.

### HM-XM-007: Don't modify frozen contract files
- **Spec**: Orchestration plan (freeze policy)
- **Discovered**: Orchestration planning session
- **Trap**: Modifying interface contract files without going through the change protocol
- **Wrong**: Editing a frozen interface file to accommodate your implementation
- **Right**: If you need a contract change: document what and why → surface to Principal at Integration Checkpoint → Principal approves or redirects → change applied centrally
- **Why**: Parallel agents depend on stable interfaces. Unilateral changes break other modules' implementations.

### HM-XM-008: Entries created in current session have session_distance = 0
- **Spec**: §7.4 (Hybrid decay)
- **Discovered**: CP-001.03 / Assessment 1
- **Trap**: Not handling the current-session special case
- **Wrong**: Always computing session distance as `current_index - last_useful_index` — undefined for entries created this session with no prior access
- **Right**: When `created_session_index == current_session_index`: RS = 1.0 (maximally fresh). When `last_useful_accessed_session_index == current_session_index`: session_distance = 0.
- **Why**: New entries should be maximally fresh. Without this, they'd use the fallback path and potentially get a non-zero distance.

### HM-XM-009: Restrict a vec0 KNN with a rowid subquery, never a literal list, and before the cut
- **Spec**: §5.2 step 2 (all state requests), §5.8, §5.9; CP-stm-080 C1b/C10–C13, DD17; CP-stm-082 B4/B5
- **Discovered**: CP-stm-080 (2026-10-10), measured on sqlite-vec v0.1.9 / SQLite 3.53
- **Trap**: Taking the nearest k project-wide and filtering afterwards (by join, `WHERE`, or in JavaScript), or restricting with a literal `rowid IN (?)`
- **Wrong**: `... WHERE embedding MATCH ? AND k = ?` then dropping rows outside the filter — excluded rows consume the budget (`session_search` kept 10% of its in-session candidates, `file_search` 40%). A one-element literal `rowid IN (?)` is applied after the cut and silently returned zero rows where the right row existed
- **Right**: `... WHERE embedding MATCH ? AND rowid IN (SELECT id FROM <table> WHERE <eligibility>) AND k = ?`, for every eligible set including a single row; then join metadata outside the KNN (a `MATERIALIZED` CTE keeps the planner from re-running it per outer row). All state requests prefilter active types/current-or-archive eligibility and metadata before the cut with `k = min(M, 4096)`; excluded-vector growth never inflates k. File search uses `rowid IN (SELECT pf.id FROM project_files pf WHERE pf.file_id IN (SELECT m.id FROM project_file_manifest m WHERE <current-source eligibility and bound filters>))` in both filtered and unfiltered arms. CP-stm-111 rejects unsafe manifest names before loading bodies through one JSON text binding and `json_each(?)`, normally `[]`: its bind count is independent of manifest cardinality, though that one value grows with rejected paths. Do not replace the subquery with a cardinality-sized literal/binding list. Clamp every vector arm to `VEC0_MAX_K = 4096`: above it vec0 errors, the caller's catch empties the arm, and meaning search goes dark without an error
- **Why**: Both failures return plausible, non-empty hybrid results (keyword hits fill the gap), so no test that only checks for non-empty output notices them. Tests must assert a named vector-only target inside the filter, with nearer rows outside it, and the singleton case

### HM-XM-010: `embedding_status = 'complete'` must mean a vector row exists
- **Spec**: §4.1 (`sams_update`, `sams_supersede`, `sams_merge`), §4.2 step 10, §4.5 (*Reconcile*, *Claim pattern*), §7.6.1, §8.5 step 3, §9.9; CP-stm-080 C14–C17 and the Part C audit follow-ups (SAMS `8329391`); CP-stm-082 A4/revised D4
- **Discovered**: CP-stm-080 Part C (2026-10-10/11). On 2026-10-09, 195 current entries in five projects were `complete` with no `vec_state_entries` row. The Part C audit established the cause: every `target_project` write, including one naming the writer's own project, went through `openTargetDb`, whose connection never loaded vec0, so the vector INSERT failed and the catch kept `complete` (all 162 of its 194 entries not created by supersede carry the routed-write `source_project_id`; 0 of 2,818 direct writes are affected)
- **Trap**: Treating the status as proof of a vector — setting `complete` once embedding succeeds, before or regardless of the vector INSERT, or swallowing a vector-write error and leaving the status as it was
- **Wrong**: Insert the row as `complete`, then `try { INSERT INTO vec_state_entries … } catch { /* vec0 may not be available */ }`. The entry looks done: backfill claims only `pending`, so it is never retried and meaning search cannot find it. A current active-type missing-vector backlog also defers maintenance's session catch-up, except provider-confirmed `failed` rows (CP-stm-082 A3). Likewise `INSERT OR REPLACE` into vec0 on an occupied rowid: sqlite-vec v0.1.9 rejects it, and the backfill batch rolls back on every retry.
- **Right**: Record `complete` only after the vector INSERT succeeds; on a caught failure set `pending` and log a warning. Replace a vector with DELETE, then INSERT. Before draining, re-queue current active-type `complete` rows that have no vector row, but treat an unreadable vector table (no vec0 on the connection) as unknown, never as "every vector is missing". sqlite-vec is loaded per connection, so every connection that writes vectors loads it itself, before migrations: `openTargetDb`, bootstrap's writer connection and the contamination script's cleanup connection now do (`loadExtensions` never throws; on failure the write ends `pending`). The guarded legacy `seed-from-projectstate.ts` instead passes explicit null to `writeMigrationEntry`: it requests no embedding, writes no vector and leaves entries `pending` for real backfill, without a mock provider or a new loader. Drain only when the connection has vec0. In the result transaction, write only if the row is still active-type, `in_progress`, unchanged in content and valid; resets outside it touch only claims still `in_progress`. A normal backup drops vector tables wholesale and resets every non-pending state-entry status in the copy, regardless of type/validity, preserving unique data and source entries/vectors. This prevents false completion for archived/retired rows without enlarging work: drain/reconcile/Task 5 still select only current active types, so ordinary backfill does not automatically restore archived meaning search. Rare loader/drop failure may retain vectors with pending status—the benign direction, not completion without a vector.
- **Why**: A flag that nothing checks against the vector table turns one swallowed error into a permanent gap, because every consumer (backfill, the maintenance hold, search) trusts it. Tests must use real vec0, or a connection without it, and assert the physical vector row, not the status

---

*End of Implementation Hazard Map — SAMS v0.21.1*
