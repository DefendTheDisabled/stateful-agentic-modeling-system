# SAMS v0.21.1 — Cross-Reference Map
Author: Principal-Partner 2026-03-13
Edited by: Partner-Opus 2026-10-12T20:25-05:00 — CP-stm-081 C7: §5.1 and §5.2 gain the entry-ID address and superseded_by dependencies
Edited by: Partner-GPT 2026-10-13T22:35-05:00 — CP-stm-083 C3/C6: shared state/file scope, source outcomes, readonly target context and supplied roots
Edited by: Partner-GPT 2026-10-14T22:17-05:00 — distinguish retained legacy injection dependencies from the current CP-stm-085 start path
Edited by: Partner-GPT 2026-10-15T03:22-05:00 — integration-2 keeps CP-stm-083's search edges and CP-stm-085's scoped session-start note; no map-body change.
Edited by: Partner-Opus 2026-10-16T20:33-05:00 — CP-stm-087: B2c default-search edges, word-match index, external CLI, A2 observations; 6.2's importance edge scoped to R0+F

**Session-start scope (CP-stm-085).** The older edges from automatic injection to composite scoring, content gates, phase/MMR fill, per-tier caps and reintroduction are no longer production start dependencies; those helpers remain public. For current Mode 1 follow SPEC §5.5 (ranked index), §6.4 (global representation yield), §6.5 (start pipeline) and §2.7 (host delivery). Historical line numbers and older pipeline edges below are not a current implementation index. This does not relabel the entire map as historical or alter the separately documented search and activation contracts.

## Purpose
Directed dependency graph of spec section references. Shows which sections reference which, identifying keystones and dependency chains. Use before implementing a module to understand what influences it and what depends on its output.

## How to Use
Before implementing a module, check this map to understand what other sections influence your module and what sections depend on your module's output. Keystone sections require the most careful implementation — errors propagate widely.

---

## Keystone Sections

The 5 most-referenced sections, ranked by how many other sections depend on them:

### 1. §6.2 Relevance Scoring (L2459-2753)
**Referenced by 12+ sections.** Defines the canonical `base_score`, `importance_score`, Subject Halo, content gate, epistemic status multiplier, phase boost, and the full scoring CTE. Every scoring path (injection, search, activation) depends on formulas defined here.
- **Why keystone**: A bug in §6.2 scoring formulas breaks injection (§6.5), search ranking (§5.2), and activation (§6.11.2) simultaneously.

### 2. §7.4 Accessibility Dynamics (L3617-3757)
**Referenced by 8+ sections.** Defines the hybrid session-based decay model (stability, retrieval_strength, effective_distance), storage strength increments, utility feedback mechanics, and the intra-session guard.
- **Why keystone**: Feeds `blended_retrieval_strength` (40% of raw_base_score). Changes to decay parameters affect every score in the system.

### 3. §2.7 Integration Specifications (L557-748)
**Referenced by 7+ sections.** Defines plugin startup/shutdown, session-start hook, post-compaction re-injection, session tree detection, embedding service, DTD_ROOT discovery, and SQLite binding requirements.
- **Why keystone**: Provides the runtime infrastructure that §3.16 (sessions), §6.5 (injection pipeline), §6.11 (activation engine), and §4.5 (embedding) all depend on.

### 4. §4.3 AUDN Decision Engine (L1466-1531)
**Referenced by 6+ sections.** Defines content hash normalization, similarity thresholds, and the REINFORCE/MERGE_SUGGESTED/CREATE action model.
- **Why keystone**: Every write operation (§4.1, §4.2) routes through AUDN. Confidence dynamics (§7.4.1) trigger on AUDN actions. Content normalization is shared with §6.8 (content-hash normalization).

### 5. §3.16 Session Lifecycle (L1003-1040)
**Referenced by 6+ sections.** Defines session creation, activity tracking, inactivity threshold, session_index counter, and the `SessionContext` in-memory map.
- **Why keystone**: Session-related data (session_index, session_id) flows into: §6.5 (injection boundary), §7.4 (decay formula), §6.11 (activation turn tracking), §4.1 (write attribution), §7.6 (maintenance trigger).

---

## Full Dependency Graph

### §1 Introduction (L133-275)
- **References**: None (foundational definitions)
- **Referenced by**: All sections (terminology, design principles, tier definitions)
- **Primary module**: Module 1 (project scaffolding)
- **Also relevant to**: All modules (vocabulary)

### §2.1-2.4 Architecture Overview + Storage (L288-365)
- **References**: §1.3 (system overview)
- **Referenced by**: §3.1 (schema), §8 (cross-project), §2.7 (DTD_ROOT)
- **Primary module**: Module 1 (project scaffolding)

### §2.5 Interface Architecture (L366-401)
- **References**: §4.1 (write tools), §5.1 (read tools), §2.6 (agent instructions)
- **Referenced by**: §4.1 (tool registration rules), §5.1 (tool registration)
- **Primary module**: Module 8 (plugin integration)

### §2.6 Integration Points (L402-555)
- **References**: §2.7 (session tree for attribution), §4.1 (write tools), §5.1 (sams_rate_retrieval), §6.11 (activation engine), §6.8 (presentation markers)
- **Referenced by**: §4.1 (delegation context), §3.16 (session hooks), §6.5 (injection hook), §6.11 (activation within messages.transform)
- **Primary module**: Module 8 (plugin integration)
- **Also relevant to**: Module 10 (agent config/skills)

### §2.7 Integration Specifications (L557-748) — KEYSTONE
- **References**: §3.16 (session lifecycle), §6.5 (injection pipeline), §6.11 (activation), §4.5 (embedding service), §7.6 (maintenance check)
- **Referenced by**: §3.16 (session hooks), §6.5 (session-start hook sequence), §6.11.0 (critical entry monitor), §4.5 (embedding invocation), §6.7 (post-compaction re-injection), §4.1 (delegation attribution), §6.8 (presentation markers)
- **Primary module**: Module 8 (plugin integration)
- **Also relevant to**: Module 2 (database), Module 6 (injection), Module 7 (activation)

### §3.1-3.2 Schema + State Entry Model (L751-823)
- **References**: §6.2 (foundational flag usage), §7.4 (accessibility columns), §7.4.1 (confidence columns)
- **Referenced by**: §4.1 (tool schemas reference columns), §4.2 (write pipeline), §4.4 (defaults), Appendix A (DDL)
- **Primary module**: Module 2 (database)

### §3.3-3.6 Bi-Temporal + History + Lineage (L825-888)
- **References**: §7.3 (supersession), §7.8 (false coherence)
- **Referenced by**: §4.1 (sams_supersede, sams_merge), §5.3 (temporal queries), §7.2 (versioning)
- **Primary module**: Module 2 (database)

### §3.7 Graph Layer (L875-904)
- **References**: §7.5.2 (edge lifecycle)
- **Referenced by**: Appendix D (phase 2 items), §7.5.2 (edge dormancy)
- **Primary module**: Module 2 (database — schema only in Phase 1)

### §3.8-3.9 FTS5 + Vector Search (L906-933)
- **References**: §4.5 (embedding generation), Appendix A (triggers)
- **Referenced by**: §5.2 (hybrid search pipeline), §6.11.1 (activation detection), §4.3 (AUDN fallback)
- **Primary module**: Module 2 (database)
- **Also relevant to**: Module 5 (search), Module 7 (activation)

### §3.12 Co-Activation Tracking (L951-966)
- **References**: §7.5.1 (co-activation dynamics), §7.6.1 (TTL maintenance)
- **Referenced by**: §5.1 sams_get_state (related_entries), §7.5.1 (update mechanism)
- **Primary module**: Module 2 (database)
- **Also relevant to**: Module 5 (search — metadata exposure)

### §3.16 Session Lifecycle (L1003-1040) — KEYSTONE
- **References**: §2.7 (session hooks), §7.6 (maintenance trigger), §6.5 (injection pipeline)
- **Referenced by**: §6.2 (current_session_index in CTE), §7.4 (session-based decay), §6.5 (session boundary resolution), §6.11 (activation turn tracking), §4.1 (write attribution session), §3.17 (session reference)
- **Primary module**: Module 8 (plugin integration)
- **Also relevant to**: Module 6 (injection), Module 3 (scoring)

### §3.17-3.20 Telemetry Tables (L1042-1110)
- **References**: §2.6 (session tree detection for delegation_events), §7.4 (retrieval_feedback → utility scoring)
- **Referenced by**: §5.1 sams_sql (governed write targets), §7.4.1 (validation trigger)
- **Primary module**: Module 2 (database)

### §4.1 Agent Write Tools (L1115-1406)
- **References**: §4.2 (write pipeline), §4.3 (AUDN), §2.7 (delegation attribution), §7.4.1 (confidence dynamics), §7.8 (false coherence — merge generation, coherence check)
- **Referenced by**: §4.2 (step references), §7.1-7.3 (lifecycle operations), §9.4 (migration)
- **Primary module**: Module 4 (write pipeline)

### §4.2 Write Processing Pipeline (L1408-1465)
- **References**: §4.3 (AUDN at step 9), §4.4 (defaults at step 2), §4.5 (embedding at step 8), §6.8 (content normalization at step 7), §3.8 (FTS5 triggers at step 10)
- **Referenced by**: §4.1 (tool implementation), §7.1 (entry creation)
- **Primary module**: Module 4 (write pipeline)

### §4.3 AUDN Decision Engine (L1466-1531) — KEYSTONE
- **References**: §6.8 (content normalization procedure), §4.5 (embedding for similarity)
- **Referenced by**: §4.2 step 9 (write pipeline), §4.1 sams_write (REINFORCE/MERGE_SUGGESTED returns), §7.4.1 (REINFORCE triggers confidence update), §9.4 (migration dedup)
- **Primary module**: Module 4 (write pipeline)

### §4.5 Embedding Generation (L1603-1670)
- **References**: §2.7 (embedding service), §3.9 (vec0 tables)
- **Referenced by**: §4.2 step 8 (write embedding), §5.2 step 2 (search embedding), §6.2 (content gate cosine), §6.11.1 (activation semantic candidates), §4.3 (AUDN similarity)
- **Primary module**: Module 4 (write pipeline — embedding provider)
- **Also relevant to**: Module 5 (search), Module 6 (injection), Module 7 (activation)

### §5.1 Read and Injection Tools (L1725-2028)
- **References**: §5.2 (search pipeline; entry-ID address), §6.5 (injection pipeline), §3.19 (retrieval_feedback), §7.4 (utility feedback effects), §3.3-3.6 (`supersedes_id` and lineage for `superseded_by`)
- **Referenced by**: §2.5 (tool inventory), §6.1 (Mode 3 tools), §7.4 (Testing Effect on access)
- **Primary module**: Module 5 (search/retrieval)

### §5.2 Hybrid Search Pipeline (L2196-2316) 
- **References**: §3.8 (FTS5), §3.9 (vec0), §6.2 (importance_score as RRF input in R0+F only; confidence/status post-multipliers, also B2c preferences), §5.1 (filters; entry-ID result shape), §5.4 (remote scope of an entry-ID address), §3.10 (federation registry for entry-ID routing); CP-stm-087: B2c scoring and coverage (`read/search-experiment.ts`, `read/search-coverage.ts`, `read/search-coverage-postings.ts`), word-match index schema (3.11/3.15 at integration; `core/search-coverage-schema.ts`, migration 15), A1 labels (`read/search-labels.ts`), A2 observations (`core/search-observation-schema.ts`, migration 14; `plugin/search-observations.ts`)
- **Referenced by**: §5.1 sams_search (implementation), §5.4 (cross-project merge), §6.2 design note (clarifying search vs injection path)
- **Primary module**: Module 5 (search/retrieval)
- **Also relevant to**: Module 3 (scoring), Module 9 (federation: entry-ID routing)

### §6.1 Three-Mode Injection Architecture (L2442-2457)
- **References**: §6.5 (Mode 1 pipeline), §6.11 (Mode 2 activation), §5.1 (Mode 3 tools), §2.7 (messages.transform hook)
- **Referenced by**: §1.1 (scope), §2.3 (data flow), §2.6 (session hooks)
- **Primary module**: Module 6 (injection)

### §6.2 Relevance Scoring (L2459-2753) — KEYSTONE
- **References**: §7.4 (retrieval_strength, stability), §3.2 (foundational, subject columns), §7.4.1 (effective_confidence)
- **Referenced by**: §5.2 step 3a (importance_score, R0+F search only; B2c and L1 build no importance list), §5.2 step 6 (confidence/status multipliers), §6.4 (budget fill scoring), §6.5 step 7 (content gate), §6.11.2 (activation post-multipliers), §5.5 (available-state index ordering), §6.6 (cold start weight adjustment)
- **Primary module**: Module 3 (scoring)

### §6.4 Token Budget Management (L2755-3043)
- **References**: §6.2 (scoring for ranking), §6.5 steps 8-9 (MMR + partition fill)
- **Referenced by**: §6.5 (pipeline steps 5-9), §6.3 (tier budget allocation)
- **Primary module**: Module 6 (injection)
- **Also relevant to**: Module 3 (scoring — subject dampening)

### §6.5 Session Start Pipeline (L3045-3175)
- **References**: §6.2 (scoring at step 7), §6.4 (budget at steps 5-9), §3.16 (session boundary at step 2), §6.7 (reintroduction at step 12), §6.8 (presentation markers at step 14), §5.5 (available-state index at step 11)
- **Referenced by**: §2.7 (session-start hook), §6.1 (Mode 1 implementation)
- **Primary module**: Module 6 (injection)

### §6.7 Reintroduction Tracking (L3194-3220)
- **References**: §6.8 (content hashing), §6.11.3 (awareness gate)
- **Referenced by**: §6.5 step 12 (injection logging)
- **Primary module**: Module 6 (injection)

### §6.8 SAMS Presentation Markers and ICM Boundary (L3222-3252)
- **References**: §4.3 (content normalization shared procedure)
- **Referenced by**: §6.5 step 14 (marker wrapping), §6.7 (content hashing), §6.11.4 (activation markers)
- **Primary module**: Module 6 (injection)
- **Note**: §5.1 retrieval results are ordinary tool outputs — no marker envelope, and no ICM management requirement is imposed from here.

### §6.11 Activation Engine (L3275-3587) 
- **References**: §6.2 (effective_confidence, status_multiplier post-multipliers), §6.11.3 → §2.7 (compaction awareness), §3.8 (FTS5 for stimulus detection), §3.9 (vec0 for semantic candidates), §6.8 (activation markers)
- **Referenced by**: §6.1 (Mode 2 definition), §2.7 (registered in messages.transform), §2.6 (activation within session hooks)
- **Primary module**: Module 7 (activation engine)

### §6.11.0 Critical Entry Monitor (L3279-3309)
- **References**: §3.2 (foundational flag), §6.11.3 (awareness gate exclusion)
- **Referenced by**: §6.11 (pre-check before standard activation)
- **Primary module**: Module 7 (activation engine)

### §7.4 Accessibility Dynamics (L3617-3757) — KEYSTONE
- **References**: §3.19 (retrieval_feedback triggers updates), §5.1 (sams_rate_retrieval), §3.2 (column definitions)
- **Referenced by**: §6.2 (retrieval_strength in raw_base_score, stability CTE), §4.2 step 11 (REINFORCE updates), §7.4.1 (confidence dynamics)
- **Primary module**: Module 3 (scoring)

### §7.4.1 Confidence Dynamics (L3759-3798)
- **References**: §6.2 (effective_confidence formula), §4.3 (AUDN REINFORCE trigger), §4.1 sams_supersede/merge (contradiction/merge triggers)
- **Referenced by**: §6.2 (effective_confidence multiplier), §3.20 (validation trigger)
- **Primary module**: Module 3 (scoring)

### §7.6 Maintenance Architecture (L3860-3945)
- **References**: §3.16 (session_index modulo trigger), §3.12 (co-activation TTL), §7.5.2 (edge dormancy), §4.5 (embedding backfill)
- **Referenced by**: §2.7 (startup sequence), §3.16 step 1c (maintenance check)
- **Primary module**: Module 8 (plugin integration — Tier 1), Module 10 (state-manager — Tier 2)

### §7.8 False Coherence Defense (L3956-3971)
- **References**: §3.6 (state_lineage), §4.1 sams_merge (merge_generation, coherence check), §7.4.1 (confidence inheritance)
- **Referenced by**: §4.7 (merge protection lifecycle), §7.6.2 (cognitive maintenance review)
- **Primary module**: Module 4 (write pipeline — merge), Module 10 (state-manager — review)

### Appendix A: Complete SQL Schema (L4267-4897)
- **References**: All §3 sections (authoritative DDL for all tables)
- **Referenced by**: §3 sections defer to Appendix A for complete DDL. Module 2 (database initialization).
- **Primary module**: Module 2 (database)

### Appendix B: Tunable Parameters (L4901-5090)
- **References**: All formula sections (parameter sources)
- **Referenced by**: §10.1 (calibration methodology)
- **Primary module**: All modules (configuration)

---

## Module Dependency View

For each implementation module: which spec sections are primary, which are secondary dependencies.

### Module 1: Project Scaffolding
- **Primary**: §2.4 (storage), §2.7 (DTD_ROOT discovery), §3.15 (migration strategy), §3.10 (federation schema)
- **Secondary**: §8.1-8.2 (project isolation, federation architecture)

### Module 2: Database Layer
- **Primary**: §3.1-3.20 (all schema), Appendix A (authoritative DDL)
- **Secondary**: §4.4 (metadata defaults), §2.7 (PRAGMA config)

### Module 3: Scoring Engine
- **Primary**: §6.2 (all scoring formulas), §7.4 (accessibility/decay), §7.4.1 (confidence dynamics)
- **Secondary**: §5.2 step 3 (RRF for search variant), §6.11.2 (activation scoring variant)

### Module 4: Write Pipeline
- **Primary**: §4.1 (tool definitions), §4.2 (processing pipeline), §4.3 (AUDN), §4.4 (defaults), §4.5 (embedding)
- **Secondary**: §7.4.1 (confidence triggers), §6.8 (content normalization), §4.7 (merge protection)

### Module 5: Search/Retrieval
- **Primary**: §5.1 (tool definitions), §5.2 (hybrid search pipeline), §5.3-5.6 (temporal, cross-project, progressive disclosure)
- **Secondary**: §6.2 (importance_score formula), §3.8-3.9 (FTS5/vec0), §5.7 (read-path degradation; query embedded as written, no template)
- **CP-stm-083 source boundary**: `core/search-scope.ts` owns state/file scope precedence and read-only target leases. `read/search.ts` owns one address lookup, per-project state scoring and metadata ordering; `files/search.ts` owns sync keyword-only versus async shared-vector search, per-project file RRF and known roots. §5.4 supplies `sources`/merge rules to both; §5.9 preserves file-specific physical KNN depths, filters, counts and no retrieval credit. Another project's state context comes from its §2.4 stored snapshot and project counter/phase (§6.2/§7.4), not the caller. Tool roots are passed by §2.7 integration; remote roots are registry paths (§3.10).

- **CP-stm-087 source boundary**: `constants.ts` `SEARCH_RANKING_FAMILY` selects the release family; `read/search.ts` `resolveSearchFamily` and `b2Search` (exhaustive gathering, one read snapshot through page hydration, L1 fallback); `write/pipeline.ts` and `write/tools.ts` call `write/search-coverage-maintenance.ts` for their own written row; `lifecycle/coverage-maintenance-job.ts` is reachable only from `scripts/apply-migrations.ts`; `lifecycle/backup.ts` resets the copy's index; `read/status.ts` reports index mode, pending rows and observation size; `plugin/tools.ts`/`plugin/mcp-bridge.ts` record A2 events and carry L2 (no +0.1 storage strength outside r0f).

### Module 6: Injection Engine
- **Primary**: §6.1 (architecture), §6.2 (scoring — content gate), §6.3 (tiers), §6.4 (budget/MMR/dampening), §6.5 (14-step pipeline), §6.5.1 (formatting)
- **Secondary**: §6.6 (cold start), §6.7 (reintroduction), §6.8 (presentation markers), §6.9 (cache)

### Module 7: Activation Engine
- **Primary**: §6.11.0 (critical entry monitor), §6.11.1 (stimulus detection), §6.11.2 (activation scoring), §6.11.3 (threshold/gating), §6.11.4 (response), §6.11.5 (performance)
- **Secondary**: §6.2 (effective_confidence, status_multiplier), §3.8 (FTS5 for trigger matching), §6.8 (activation markers)

### Module 8: Plugin Integration
- **Primary**: §2.7 (startup/shutdown, hooks, session tree), §3.16 (session lifecycle), §2.6 (ICM coordination, delegation boundary)
- **Secondary**: §6.5 (injection pipeline invocation), §6.11 (activation engine hosting), §7.6.1 (Tier 1 maintenance trigger)

### Module 9: Federation
- **Primary**: §8.1-8.6 (cross-project), §3.10 (federation schema), §5.4 (cross-project search)
- **Secondary**: §2.7 (DTD_ROOT discovery), §2.4 (storage architecture)

### Module 10: Migration + Agent Config
- **Primary**: §9.1-9.8 (migration strategy), §2.6 (agent system instructions, sub-skills)
- **Secondary**: §4.1 (write tools for migration), §4.3 (AUDN for dedup), §7.6.2 (Tier 2 cognitive maintenance)
