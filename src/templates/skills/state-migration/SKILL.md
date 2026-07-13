---
name: state-migration
description: "Migration protocol for ingesting existing state files or bootstrapping from session history into SAMS. Load when performing initial migration, session bootstrap, or reconciliation after fallback episodes."
---

# SAMS State Migration — Operational Protocol
Edited by: Partner-GPT 2026-07-12T19:05-06:00 — CP-060 Rev5 legacy Agent-State annex
Edited by: Partner-GPT 2026-07-12T22:16-06:00 — CP-060 Rev6 protected structured-assessment baseline distinction
Edited by: Partner-GPT 2026-07-13T00:05-06:00 — CP-060 Rev7 bounded legacy-null-subject preimage correction
Edited by: Partner-GPT 2026-07-13T11:58-06:00 — CP-060 Rev8 bounded legacy stored-hash preimage preservation
Edited by: Partner-GPT 2026-07-13T15:48-06:00 — CP-060 Rev9 Principal-GPT director attribution and rejected-plan authority correction

## Purpose

You (state-manager) load this skill when migrating existing state files into SAMS, bootstrapping a project from session history, or reconciling after a fallback episode. This skill provides segmentation rules, classification heuristics, temporal policy, verification gates, and session-based bootstrap procedure.

Before starting, assess what information you need (source files, user preferences, session count for bootstrap). Request it from the tasking agent upfront so you can execute efficiently. Report results and any ambiguities that need user decision — but don't narrate every step.

---

## Migration Principles

**YOU ARE A DATA TRANSFER TOOL, NOT AN EDITOR.** Migration means transferring ALL content from ALL source files into SAMS entries. Every heading section in every file becomes an entry. You do not decide what is "essential" — you transfer everything. If a 1,500-line file has 40 heading sections, you create approximately 40 entries. Fewer entries than heading sections means you dropped content — that is a MIGRATION FAILURE.

Do NOT "extract the most essential elements." Do NOT summarize. Do NOT filter for relevance. Do NOT skip sections you consider redundant or low-value. Do NOT assume the primary state file is the only file to migrate — archives, agent performance files, working model overflow, and other secondary files are equally important migration targets. Transfer ALL content from ALL files. SAMS's scoring and injection system decides what's relevant at retrieval time — your job is to get it all into the database faithfully.

Five invariants govern every migration. Violating any one invalidates the run.

1. **COMPLETE transfer**: Every heading section in every source file becomes a state entry. Count the heading sections, count your entries — they must match. Report both counts in your verification.
2. **Source preservation**: Verbatim capture + provenance. Segment and classify — do not rewrite, summarize, or editorialize.
3. **Provenance required**: Every entry stores `migration_source` metadata: file path, heading hierarchy, line range, `migrated_at`, `migration_run_id`.
4. **No silent deletion**: Ambiguous or unclassifiable content becomes `observation` or `project_state` with confidence 0.40 and a metadata warning. Never drop content.
5. **Idempotency**: Content hashes + AUDN dedup prevent duplicate entries on re-runs. A migration can be interrupted and resumed safely.

---

## Preflight

Before any segmentation or writes:

1. **Tool verification**: Confirm `sams_write`, `sams_update`, `sams_search`, `sams_get_state` respond. If any tool is unavailable, STOP — report the failure to the user.
2. **DB detection**: Check whether `.state/sams.db` already has entries. If a prior migration exists, AUDN handles dedup automatically — proceed with awareness that `MERGE_SUGGESTED` responses will be frequent.
3. **Migration metadata**: Record a `migration_run_id` (UUID), `start_time`, list of `source_files`, and `model_used` (your model identifier). Store this in `project_meta` via `sams_sql`.
4. **Input file identification — ALL files, not just the primary one:**
   The most common migration failure is processing only the primary state file while overlooking archives, agent performance files, and working model overflow. You must migrate ALL state files, not just the most prominent one.
   - **Existing state files** (any framework): Confirm with the orchestrating agent (or user) which files contain project state. If the orchestrating agent provides a file list, use it as your **source manifest** and track each file through processing. If no list is provided, ask — do not assume a single file is the complete set. Common state file patterns include: primary state files, historical archives, agent/team performance tracking, working model overflow, and framework-specific memory or context files.
   - **No state files**: Proceed to Session-Based Bootstrap (below). Ask the user first — they may have files in unexpected locations.
   - **Source manifest**: Record the complete list of source files as `migration_source_files` in `project_meta`. This manifest is used by the Verification Gate to confirm all files were processed — not just the ones that happened to arrive as batches.
5. **Failure handling**: If a source file cannot be read, log the failure and continue with remaining files. Report all read failures in the verification report.

---

## Segmentation — Batch Migration Workflow

For files with many heading sections (>30), migration uses a **batch workflow** orchestrated by the primary agent:

### Step 1: Programmatic Segmentation (Primary Agent runs this)

The primary agent runs the segmentation script BEFORE tasking state-manager:

```bash
bun run tests/integration/segment-file.ts <source-file>
```

This produces a `.segments.json` file containing all segments with content, heading hierarchy, and line ranges. The script also prints a batch plan showing how to divide segments into groups of ~20.

### Step 2: Batch Classification + Writing (State-Manager, one batch at a time)

The primary agent tasks state-manager once per batch (~20 segments). Each task includes:
- The segment data for that batch (from the JSON file)
- The instruction to classify each segment and call `sams_write` for each one
- 20 `sams_write` calls per batch is manageable — do NOT try to optimize further

State-manager classifies each segment (type, confidence, tags, section, priority) and calls `sams_write` with verbatim source content. After each batch, state-manager reports entries written vs segments received.

### Step 3: Verification (State-Manager, after all batches)

After all batches are complete, state-manager runs the verification gate (below).

### For small files (<30 heading sections)

State-manager can handle the entire file in a single task. Read the file, segment at headings, classify each, call `sams_write` for each. Follow the rules below.

---

### Segmentation Rules (apply to both batch and single-task modes)

**CRITICAL: ALL segments must become entries.** Do NOT skip, merge, or summarize segments.

**PREFLIGHT COUNT (mandatory before any writes):** Count all segments received (from JSON or from reading the file). Record:
- Total segments: N
- Expected entries: approximately N (± 20% for splits/merges of very large sections)

Do NOT begin writing entries until this count is recorded.

Split each source file into candidate slices for entry creation.

**Boundary rules:**
- Segment at heading boundaries (H1, H2, H3). Each heading and its content through the next same-or-higher-level heading forms one slice.
- A single slice should represent one coherent topic. If a heading contains multiple distinct topics (e.g., a phase summary covering 5 unrelated outcomes), split at logical breaks within the section.
- Do NOT segment below H3 unless a section is unreasonably large (>2000 tokens).

**Preservation rules:**
- Preserve tables, code blocks, bullet lists, and markdown formatting verbatim.
- Do NOT transform, summarize, paraphrase, or edit content during segmentation. The source text is the entry content.

**COMPLIANCE CHECK — run mentally before writing EACH entry:**
- Does the entry content contain the original sentences from the source? → COMPLIANT
- Does the entry content contain bullet points I wrote that summarize the source? → VIOLATION — rewrite with source text
- Did I decide this section was "low value" and skip it? → VIOLATION — go back and create the entry
- Did I merge two heading sections into one entry to "keep things manageable"? → VIOLATION — split into separate entries

If you are writing a summary of the source instead of the source itself, you are not doing migration. Stop and correct.

**Provenance per slice:**
- File path (absolute or project-relative)
- Heading hierarchy (e.g., `Project History > Phase 2a: SPEC Prep`)
- `line_start` / `line_end` when feasible
- Content hash: SHA-256 of whitespace-normalized content (for idempotency)

---

## Classification

For each segmented slice, assign type, injection priority, confidence, temporal data, and tags. Reference `/sams-state-update` for entry type profiles — but use the migration-specific heuristics below for classification and the migration confidence table for scoring.

### Type Assignment Heuristics

Map markdown content patterns to SAMS entry types:

| Markdown Content Pattern | SAMS Type |
|---|---|
| "Project History", "Phase N:", milestone summaries, phase outcomes | `project_state` |
| "Working-Model", "Current Understanding", hypotheses, analytical models | `working_model` |
| "Major Decisions", "Decision:", "MD-N", alternatives/rationale blocks | `decision` |
| "Verified Facts", "Constraints", technology limits, invariants, hard rules | `constraint` |
| "Agent State", "Performance Patterns", delegation guidance per agent | `agent_state` |
| "Observations", lessons learned, insights, "Key Finding", surprises | `observation` |
| Procedures, how-to content, operational guidance, protocols, checklists | `guide` |
| "TODO", action items, "Next Steps", tasks with deadlines or owners | `todo` |
| Ambiguous or unclassifiable content | `observation` with confidence 0.40 |

**Never create `context_consolidated` entries.** This type is system-reserved for ICM consolidation output — immutable archival snapshots that state-manager does not produce.

**Post-migration type corrections**: If verification finds a migrated entry is mis-typed but the entry's core content remains valid, correct it with `sams_update(type: ..., reason: ...)`. If the mis-typing is coupled to a changed/reconceptualized entry, use `sams_supersede(type: ...)`. Do not use raw maintenance SQL for `type`: governed tools re-derive `injection_priority`/`foundational`, while maintenance mode redirects raw type edits with `type_reclassify_redirect`.

**Structural position takes precedence over content keywords.** A section under the "Project History" H2 heading is `project_state` even if it contains decision language. A section under "Major Decisions" is `decision` even if it describes project history. The parent heading determines the primary classification; content keywords are secondary signals for ambiguous cases only.

When content fits multiple types and structural position is ambiguous, prefer the more specific type. A decision that also serves as a constraint is a `decision` (with constraint implications noted in content). A working-model section containing embedded decisions should be split if feasible, or typed as `working_model` if the decisions are subordinate to the model.

### Injection Priority Assignment

| Content Currency | `injection_priority` |
|---|---|
| Current phase identity, active constraints, live working model, core project identity | `ALWAYS_LOADED` |
| Historical decisions with rationale, completed phases, reference material, older working model | `SEARCH_AVAILABLE` |
| Superseded positions, very old history, eliminated hypotheses, archived content | `ARCHIVE` |

Rule of thumb: Would an agent need this on every session start? → `ALWAYS_LOADED`. Would it answer a specific question? → `SEARCH_AVAILABLE`. Is it mainly historical record? → `ARCHIVE`.

### Migration Confidence Defaults

These differ from the standard creation default of 0.80. Calibrate based on the source context:

| Source Context | Confidence | Rationale |
|---|---|---|
| Verified facts / constraints | 0.90 | Explicitly confirmed in source |
| Decisions with clear rationale | 0.85 | Documented reasoning |
| Historical phase summaries | 0.75 | Completed, reviewed context |
| Working-model current snapshot | 0.70 | Active understanding, may evolve |
| Working-model older sections | 0.50 | May be stale or superseded |
| Unclassifiable / ambiguous | 0.40 | Low confidence, flagged for review |

### Tags and Triggers

- **Tags**: Extract from heading text, key terms, and subject matter. Be specific — `["scoring-pipeline", "content-gate"]` over `["technical"]`.
- **Triggers**: Do NOT auto-populate during migration. Store promising trigger phrases as `candidate_triggers` in metadata for later review. The user or future maintenance can promote candidates to active triggers.

---

## Temporal Reasoning

Extract temporal data carefully. Date hallucination is a critical failure mode.

**Extraction hierarchy** (most reliable first):
1. Explicit dates in headings: `### Phase 2a: SPEC Prep Work (Mar 3, 2026)` → `valid_at: '2026-03-03'`
2. Dates in metadata lines or table cells: `Last Updated: 2026-03-19` → extract directly
3. Dates in prose: `"On March 5, the team decided..."` → extract with care
4. Relative dates: `"last week"`, `"after Phase 1"` → mark `temporal_precision: 'inferred'` in metadata

**Inferred dates**: When you derive a date from context rather than explicit text, mark it with `temporal_precision: 'inferred'` in entry metadata. This signals downstream consumers that the date is an estimate.

**No date signal**: When no temporal information exists — leave `valid_at` NULL. Add a `temporal_uncertainty` note in metadata (e.g., `temporal_uncertainty: 'No date signal in source section'`). NEVER fabricate a date.

**Ordering**: When migrating content that shows evolution (e.g., working-model revised across phases), create entries in chronological order so `valid_at` timestamps form a coherent sequence.

---

## Write Execution

### First Migration (Empty DB)

Create entries via `sams_write` with:
- All classification fields from above
- Provenance metadata: `migration_source`, `migration_run_id`, file path, heading hierarchy, line range
- Content hash for idempotency
- **compact_summary**: Generated automatically by SAMS (content passthrough for entries ≤50 tokens, extractive placeholder for longer entries). After writing all entries in your batch, generate concise summaries for entries where the write response indicated `compact_summary_status: 'pending'`. Use `sams_update` with the `compact_summary` parameter. Write a genuine summary capturing the key point — not the opening lines.

Process files in logical order: project identity / overview first, then historical phases (chronological), then current state, then working model, then supporting material.

### Incremental Re-runs

AUDN handles dedup automatically. Expect frequent `MERGE_SUGGESTED` responses. Apply this resolution policy:

| AUDN Response | Action |
|---|---|
| `CREATE` | Normal — new entry created |
| `REINFORCE` | Content hash match — existing entry strengthened. No action needed. |
| `MERGE_SUGGESTED` — same fact, updated content | `sams_supersede` the old entry. Preserves lineage. |
| `MERGE_SUGGESTED` — ambiguous similarity | Create new entry (`skip_audn: true`), link via metadata, flag for user review. |

### Supersession Chains

When source material shows evolution of understanding (e.g., working-model sections revised across multiple project phases), create entries in chronological order. Link newer entries to older via `supersedes_id`. The supersession chain IS the project's intellectual history — it shows how understanding evolved.

### Discuss with the User

After completing each major source section (e.g., "Project History", "Major Decisions"), report:
- Headings in this section: N
- Entries written: M
- Any headings skipped or merged: [list or "none"]

If M < N, explain why before proceeding. This creates visible checkpoints that surface compression during execution rather than only at final verification.

Report any ambiguities or low-confidence assignments. Ask whether the classifications feel right before proceeding to the next section.

### Post-Migration Curation

Migration creates verbatim entries — faithful transfer, not structural optimization. After migration completes and the verification gate passes, the migrated working_model entries may need curation:

- **Monolith working-model sections** from markdown files often cover multiple topics in one heading section. Migration correctly transfers them as single entries. Post-migration, apply the Working-Model Curation workflow from `/sams-state-update` to decompose oversized entries at logical boundaries.
- **Subject_id assignment** during migration uses the heading text or source section name. Post-migration curation may refine subject_ids to follow the subject-per-topic protocol (one subject per concept, tags for grouping).
- **Tier assignment** during migration follows the injection priority table above. Post-migration review may adjust specific entries — e.g., splitting a 2,000-token ALWAYS_LOADED working_model entry into a 400-token core assertion (ALWAYS_LOADED) and a 1,600-token detail entry (SEARCH_AVAILABLE).
- **Type assignment mistakes** found after migration should be corrected through governed reclassification (`sams_update(type: ..., reason: ...)` for label-only correction, `sams_supersede(type: ...)` for reconceptualized content), not maintenance SQL.

This is NOT part of the migration itself. Migration is complete when the verification gate passes. Curation is a separate, subsequent step — and is ideal, but optional. SAMS's scoring and injection system handles imperfect structure gracefully.

---

## Verification Gate

Migration status advances to `'adopted'` ONLY after ALL ten checks pass. Run these after completing all writes.

### Structural Integrity (input validation)

| # | Check | Requirement |
|---|---|---|
| 1 | **Source manifest coverage** | Query `migration_source_files` from `project_meta`. Verify that EVERY file in the manifest has corresponding entries in the database (check provenance metadata for file paths). If the manifest lists 3 files but entries only reference 2, the migration is INCOMPLETE — report which files are missing and do NOT advance `migration_status`. If no manifest exists (legacy migration), check provenance metadata across all entries and report the distinct source files found — ask the orchestrating agent whether additional files exist. |
| 2 | **Count sanity — HARD FAIL** | Compare actual entry count against preflight heading count (summed across ALL source files). If actual entries < (heading count × 0.8), the migration has **FAILED**. Do NOT report completion. Do NOT advance `migration_status`. Instead: state the discrepancy ("Expected ~N entries, produced M"), list heading sections not individually represented, ask user whether to redo or accept partial results. |
| 3 | **Segment continuity** | For batch migrations: verify segment indexes are contiguous (0 through N-1, no gaps) and line ranges cover the full source file from first line to last. Any gap in indexes or line ranges means silently dropped content — the "COMPLETE transfer" invariant (§1) is violated. Identify and explain any line-range gaps (e.g., empty H2 headers filtered by the segmenter are expected; content-bearing gaps are failures). |

### Output Quality (entry validation)

| # | Check | Requirement |
|---|---|---|
| 4 | **Spot checks** | Select N entries (minimum 5) at random. Verify each against source — content matches verbatim, provenance is accurate, type is reasonable. For each entry, quote a distinctive phrase from both the source file and the entry content to confirm exact match. |
| 5 | **Temporal check** | Entries from dated sections have `valid_at` populated OR explicit `temporal_uncertainty` note. No orphan dates. Report the ratio of entries with `valid_at` vs without. |
| 6 | **Embedding status** | Query `embedding_status` across all migrated entries. All entries should have `embedding_status = 'complete'`. Entries without embeddings are searchable by FTS5 keywords but invisible to semantic (vec0) queries — silently degrading hybrid search quality. If entries are 'pending' or 'failed', report count and investigate (model unavailable? circuit breaker? write pipeline issue?). |

### Operational Verification (classification + search)

| # | Check | Requirement |
|---|---|---|
| 7 | **ALWAYS_LOADED audit** | Query all entries with `injection_priority = 'ALWAYS_LOADED'`. Verify these are the structurally correct entries — project identity, core constraints, current working model, active context. Misclassification here is high-impact: a working model entry marked SEARCH_AVAILABLE won't be injected on session start; a routine history entry marked ALWAYS_LOADED wastes injection budget every session. Random spot-checks have < 3% chance of catching a single misclassification among 100+ entries — this deterministic check is necessary. |
| 8 | **Section distribution** | Query entry counts grouped by `section`. Verify proportions match the source file structure. A file with 80 decision headings should produce ~80 decision entries, not 40 (compression) or 120 (fragmentation). Flag any section where entry count diverges > 20% from heading count. |
| 9 | **Search check** | `sams_search` returns results for 3-5 known terms, decisions, or concepts from the source files. Include at least one semantic query (natural language description with zero keyword overlap to test vec0) and one keyword query (exact term from a heading). Confirms entries are indexed and searchable across both modalities. |

### Report

| # | Check | Requirement |
|---|---|---|
| 10 | **Migration report** | Produce a migration report covering: total entries by type and injection_priority, ALWAYS_LOADED entry list, embedding status summary, temporal coverage ratio, section distribution table, list of warnings, entries flagged for review, any failed checks. Present to the user. |

If any check fails, diagnose and fix before advancing. Re-run the failing check after fixes.

---

## Session-Based Bootstrap

For projects without existing state files — or as a supplement to file-based migration when state files are sparse. This is cognitive distillation from session history, not automated extraction.

### Workflow

1. **Interactive dialogue**: Ask the user how many prior sessions to process. Default minimum: 5. Offer to process more for projects with extensive history. Explain what you are doing: *"I'll read your recent session history to create a baseline understanding of your project. SAMS will continue learning over time, but this gives it enough context to be useful immediately."*

2. **Session identification**: Use `session_list` to find sessions for this project. Filter by date range if the user specifies. Note session count and date range for the user.

3. **Session reading**: Process sessions in reverse chronological order (most recent first — freshest context is most valuable). Use `session_read` with `exclude_textless_messages: true` to focus on reasoning (tool payloads are never included). For large sessions, use `offset`/`limit` to paginate.

4. **Cognitive distillation**: Apply reasoning to identify state-worthy insights from each session:
   - Decisions made and their rationale
   - Constraints discovered or confirmed
   - Working-model elements — current understanding, hypotheses, analytical frameworks
   - Project identity and phase information
   - Agent performance patterns
   - Observations, surprises, lessons learned

   This requires your judgment. Not everything in a session is state-worthy. Extract the signal — what should future agents inherit?

5. **Entry creation**: Write extracted insights as SAMS entries using the same classification heuristics and confidence table as file-based migration. Provenance metadata:
   - `migration_source: 'session_history'`
   - `source_session_id`: the session ID
   - `source_message_range`: approximate message range (e.g., `'messages 15-28'`)

6. **Review with user**: After processing each session (or batch of sessions), summarize what you extracted. Ask whether the entries capture the right insights. Adjust before proceeding.

---

## Safety Constraints

- **Never read `.env` files.** Do not access any file likely to contain credentials or secrets.
- **Exclusion lists**: Respect any user-specified file exclusions. Do not ingest files the user marks as off-limits.
- **State file tracker exclusion**: Do not ingest state tracking files (e.g., `project-state.md` itself as a project file entry — it is a migration SOURCE, not a project file to be indexed). The file ingestion pipeline handles project file indexing separately.
- **`.sams-export.md` files**: Skip any file with this suffix — these are SAMS-generated exports and must not be re-ingested.

---

## Reconciliation Migration

After a fallback episode (SAMS tools were unavailable; agents operated on markdown state files temporarily), reconcile changes back into SAMS.

This is an abbreviated workflow — not a full migration. The DB already has entries from the original migration; you are ingesting only the changes made during fallback.

1. **Identify changes**: Diff the markdown state files against their pre-fallback state (use git history). Extract only the new or modified sections.
2. **Segment and classify**: Apply the same segmentation and classification rules, but only for changed content.
3. **Write with AUDN dedup**: `sams_write` for new content. AUDN handles detection of existing entries. Supersede entries where the markdown version has evolved past the DB version.
4. **Lighter verification**: Coverage check (all changed sections processed) + search check (new terms findable). Full spot-check verification is optional for reconciliation — the pre-fallback entries were already verified.
5. **Restore source**: Set `state_source = 'sams'` in `project_meta` after verification. Confirm with the user.

---

## First-Time Legacy-Markdown Agent-State Annex (CP-060)

This annex applies when first migrating legacy Agent-State material whose identity vocabulary predates the current agents. It preserves historical evidence without misassigning it.

### Director-governed scope

The user or authorized director determines the migration objective and identity mapping. State-manager executes the interpretive migration; it does not unilaterally redefine who historical evidence is about.

### Preservation is not activation

Preserving historical wording, prior identifiers, and provenance does not make those identifiers current. Keep factual historical narrative intact unless exact approved authority requires a structured assessment-key correction.

### Explicit legacy tier

Classify legacy evidence explicitly as historical evidence, current Session Performance evidence, or current Performance Pattern synthesis. Do not collapse those tiers into one profile.

### Full-inventory barrier

Inventory every relevant structured row, current entry, historical entry, and source file before changing identity attribution. Resolve duplicates, exclusions, protected baselines, and absences against the complete inventory.

### Claim-level transfer review

Review each transferred claim for its actual subject. Opus-derived performance evidence may transfer to `partner-opus`; it must not transfer to a different agent merely because the agents share a role.

### Current activation

Only current, verified synthesis receives current activation priority. Historical evidence remains searchable and attributable but is not promoted merely by migration.

### Partner-GPT fresh

The protected structured baseline includes every pre-existing exact `partner-opus` and exact `partner-gpt` `session_agents` row, each bound by all nine stored fields.

Partner-GPT fresh means no inherited Principal-Partner or Partner-Opus profile/history and no CP-060 action; legitimate later Partner-GPT `session_agents` assessments remain protected evidence.

Create future Partner-GPT evidence only from Partner-GPT's own observed work. Do not confuse profile absence with the absence of legitimate structured assessments.

### No fabricated structured evidence

Do not invent `session_agents` rows, quality ratings, sessions, actor attribution, or migration proof to fill gaps. Unknown structured evidence remains unknown.

### Separate verification

Verify migrated structured assessment keys, all-nine-field protected structured preimages, narrative entry subjects, current profiles, raw provenance, and source-file preservation as separate acceptance surfaces.

### Freeze source after adoption

After verified SAMS adoption, freeze legacy markdown as historical source evidence. Later state evolution proceeds through governed SAMS tools; do not keep two editable sources of truth.

### CP-060 runtime fence

The sole bounded legacy-tag-only semantic preimage is `state-model:374`: both subject fields are NULL and its exact ordered tags contain one `principal-partner`; CP-060 replaces that tag in place, sets `subject_type='agent'` and `subject_id='partner-opus'`, and requires the exact governed UPDATE field order `tags, subject_type, subject_id`.

The sole bounded legacy stored-hash semantic preimage is `state-model:486`: CP-060 requires stored `content_hash=7d8336a19d548dec8d32ab86194dbc3a0472fe3b284628eb14cf9e7dd7a0f05d` and recomputed `normalized_content_hash=790968a6857156f85246af7cc55b5ba54cbe55b1c707629223d9e65b3d72047a` only for that exact UPDATE before/after authority, preserves raw content and both hash strings unchanged, and grants no content-hash repair or general mismatch authority.

This is preimage preservation, not content-hash repair. It does not change the format-2 plan, the 32-disposition universe, the two-field `state-model:486` governed footprint, or the strict equality rule for any other entry, action, or template.

CP-060 format-2 authority directed by Principal-GPT requires `on_behalf_of_actor_type=principal`, `on_behalf_of_actor_id=Principal-GPT`, and `acf_role=Principal-GPT`; `principal-partner` is not valid for that director tuple.

The compiler carries `on_behalf_of_actor_type` from the validated semantic plan into every governed core call; it never hard-codes `principal-partner`.

Governed core storage continues to normalize the boundary role to `actor_type='agent'`; CP-060 does not rewrite historical stored actor fields.

The proposed semantic-plan digest `5b3b65a3785f9ae12d0e01b0d49473e54bff0cd17354e2475034cc2f0e64f5df` was audit-rejected before approval and must not be prepared, rehearsed, executed, or reused as authority.

The final Rev8 read-only census found twelve plan-bound protected Partner-GPT structured rows: nine in opencode-pr, two in state-model, one in agentic-design, and zero in context-management; future execution remains targets/snapshot-bound and stops on drift.

Before requesting approval of a regenerated semantic-plan digest, freeze an immutable, hash-identified, explicitly non-authoritative appendix containing the evidence and reasoning for the opencode-pr Partner-Opus profile disposition and content; the appendix supports human review but is not semantic-plan authority.

This one pre-production exception is exact-candidate authority, not a general permission to normalize missing subjects or tags. The other 21 Session Performance UPDATE preimages keep the normal format-2 contract.

The exact CP-060 138-row `session_agents` rekey is performed only by `/sams-agent-identity-migration` through its private deterministic runner; never execute it inline through ordinary `sams_sql`.

The `/state-migration` Agent-State annex governs interpretive legacy preservation and activation only; it does not execute the CP-060 assessment-key rekey.
