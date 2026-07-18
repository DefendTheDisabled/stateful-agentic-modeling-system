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
Edited by: Partner-GPT 2026-07-14T21:21:20-06:00 — CP-060 Rev12 completed/no-rerun fence; initial migration behavior unchanged
Edited by: Partner-GPT 2026-07-14T22:21:36-06:00 — rewrite retained CP-060 clauses as non-operational historical evidence
Edited by: Partner-GPT 2026-07-18T13:51:42-06:00 — CP-065 executable Markdown migration provenance and verification evidence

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
3. **Provenance required**: Every Markdown entry created by migration stores the exact five-field `migration_source` object defined below: file path, heading path, line range, `migrated_at`, and `migration_run_id`.
4. **No silent deletion**: Ambiguous or unclassifiable content becomes `observation` or `project_state` with confidence 0.40. Record the ambiguity in the migration report and user-review queue; never invent unsupported metadata and never drop content.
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

The primary agent runs the segmentation script BEFORE tasking state-manager. Run it **from the target project root**. Pass the source manifest's `file_path` string unchanged as the only script argument; the script resolves that string separately for I/O but preserves its bytes as provenance identity. Do not pass an output-path argument.

```bash
bun run "<SAMS source root>/tests/integration/segment-file.ts" "<file_path exactly as recorded in migration_source_files>"
```

This writes `.migration-batches/<source-basename>/all-segments.json` plus batch files of about 20 segments. It retains every non-empty segment, including short preambles and heading sections. Every output object has this exact ordered shape:

```text
index, filePath, heading, hierarchy, level, lineRange,
estimatedTokens, segmentType, expectedContentHash, content
```

`filePath` is the untouched manifest identity. `expectedContentHash` is generated by SAMS's exported `computeContentHash()` implementation, not by an agent approximation.

### Step 2: Batch Classification + Writing (one batch per state-manager task, tasks parallel)

The primary agent launches all independent batch tasks in one parallel delegation message, one state-manager task per batch (~20 segments). Each task includes:
- The segment data for that batch (from the JSON file)
- The instruction to classify each segment and call `sams_write` for each one, including the exact executable `migration_source` object below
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
- `file_path`: the exact source-manifest identity emitted as `filePath`
- `heading_path`: the emitted `hierarchy` array; `[]` is valid only for a preamble
- `line_range`: the emitted inclusive two-integer `lineRange`
- `migrated_at`: one RFC 3339 date-time with `Z` or a numeric offset
- `migration_run_id`: one canonical UUID reused across the run
- `expectedContentHash`: external batch evidence used after the write; it is **not** a `sams_write` input field

### Executable Markdown Provenance Contract

`sams_write.migration_source` is an optional generic object in public tool schemas so detailed migration knowledge remains conditional behind this skill. Once supplied, runtime validation applies this closed contract before any session, project, target, or database work:

| Field | Runtime contract |
|---|---|
| `file_path` | Non-empty string with no leading or trailing whitespace; exact source-manifest identity |
| `heading_path` | Array of non-empty, boundary-trimmed strings; `[]` only for a preamble |
| `line_range` | Exactly two positive safe integers `[start, end]`, with `end >= start` |
| `migrated_at` | Valid RFC 3339 date-time with `Z` or numeric UTC offset |
| `migration_run_id` | Canonical UUID |

The object must contain exactly those five own data fields—no extras, symbols, accessors, or prototype-carried data. SAMS returns a fresh canonical object with cloned arrays before routing or persistence.

```json
{
  "file_path": "state/project-state.md",
  "heading_path": ["Project History", "Phase 2a: SPEC Prep"],
  "line_range": [120, 168],
  "migrated_at": "2026-07-18T13:00:00-06:00",
  "migration_run_id": "123e4567-e89b-42d3-a456-426614174000"
}
```

Runtime validation proves structural safety. State-manager must separately verify semantic source truth: `file_path` matches the manifest identity, headings and inclusive lines match the segment, the timestamp and run UUID belong to this run, and the content is verbatim.

`content_hash` is system-owned. Batch evidence MUST use the exported `computeContentHash()` / `normalizeForHashing()` semantics: remove `YYYY-MM-DD` optionally followed by `THH:MM`, trim each line, join lines, collapse whitespace, trim, then SHA-256. Do not submit or store a caller-computed hash. After CREATE or a claimed idempotent REINFORCE, read the target entry and compare its stored system `content_hash` to the segment's `expectedContentHash`.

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
- **Triggers**: Do NOT auto-populate during migration. Record promising candidates in the migration report for later user review. Do not place `candidate_triggers` or other diagnostic keys into provenance or generic metadata; a later governed update may use the supported `triggers` field when approved.

---

## Temporal Reasoning

Extract temporal data carefully. Date hallucination is a critical failure mode.

**Extraction hierarchy** (most reliable first):
1. Explicit dates in headings: `### Phase 2a: SPEC Prep Work (Mar 3, 2026)` → `valid_at: '2026-03-03'`
2. Dates in metadata lines or table cells: `Last Updated: 2026-03-19` → extract directly
3. Dates in prose: `"On March 5, the team decided..."` → extract with care
4. Relative dates: `"last week"`, `"after Phase 1"` → leave `valid_at` NULL unless the date can be grounded; record the inference and evidence in the migration report

**Inferred dates**: Do not invent unsupported temporal metadata. When a date is grounded strongly enough to use `valid_at`, record the inference and source evidence in the migration report and user review. Otherwise leave `valid_at` NULL.

**No date signal**: Leave `valid_at` NULL and record temporal uncertainty in the migration report, not in generic metadata. NEVER fabricate a date.

**Ordering**: When migrating content that shows evolution (e.g., working-model revised across phases), create entries in chronological order so `valid_at` timestamps form a coherent sequence.

---

## Write Execution

### First Migration (Empty DB)

Create entries via `sams_write` with:
- All classification fields from above
- The exact five-field `migration_source` object for every Markdown segment
- Verbatim content; system-owned hashing supplies idempotency evidence
- **compact_summary**: Generated automatically by SAMS (content passthrough for entries ≤50 tokens, extractive placeholder for longer entries). After writing all entries in your batch, generate concise summaries for entries where the write response indicated `compact_summary_status: 'pending'`. Use `sams_update` with the `compact_summary` parameter. Write a genuine summary capturing the key point — not the opening lines.

Example call shape:

```json
{
  "type": "project_state",
  "content": "<verbatim segment content>",
  "migration_source": {
    "file_path": "state/project-state.md",
    "heading_path": ["Project History", "Phase 2a: SPEC Prep"],
    "line_range": [120, 168],
    "migrated_at": "2026-07-18T13:00:00-06:00",
    "migration_run_id": "123e4567-e89b-42d3-a456-426614174000"
  }
}
```

Do not duplicate provenance in content, tags, title, or unsupported metadata. Cross-project writes add system-generated routing provenance alongside this object automatically.

Process files in logical order: project identity / overview first, then historical phases (chronological), then current state, then working model, then supporting material.

### Incremental Re-runs

AUDN handles dedup automatically. Expect frequent `MERGE_SUGGESTED` responses. Apply this resolution policy:

| AUDN Response | Action |
|---|---|
| `CREATE` | New entry created. Read it back and verify exact source coordinates plus stored `content_hash == expectedContentHash`. |
| `REINFORCE` | Existing entry strengthened through ordinary counters/confidence/audit effects. SAMS does **not** patch the existing entry's metadata or provenance. Count the segment complete only after target readback proves the existing five source coordinates and stored system hash exactly match this segment. |
| `MERGE_SUGGESTED` — same fact, updated content | `sams_supersede` the old entry. Preserves lineage. |
| `MERGE_SUGGESTED` — ambiguous similarity | No state row or provenance is stored; one NO_OP audit is emitted. Surface the collision for user/director decision. Only after explicit authorization may you retry with `skip_audn: true`; that later CREATE carries the provenance. Use supported `source_entry_id` only for a genuine source-to-fragment lineage relationship. |

Missing, malformed, or mismatched existing provenance after REINFORCE is a **collision**, not successful idempotency. Never repair it with raw SQL or a provenance patch. Report the segment, returned target ID, expected coordinates/hash, and observed coordinates/hash for decision.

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

### Exclusive State Transition Hold

After all ten checks pass, the Principal/director acquires an exclusive closeout window: quiesce every other project model turn/session and state writer; record the prior non-adopted status, exact legacy directive, and commit; replace legacy authority with the exact neutral hold below while status remains non-adopted; then verify a subsequent instruction load sees hold/no legacy authority. Only then may state-manager set and verify exact adopted. The hold is not a new persisted lifecycle status.

```markdown
## State Transition Hold

State authority transition is in progress under an exclusive closeout window. Do not perform ordinary project task work or ordinary state reads/writes. Do not read legacy markdown as authority and do not treat SAMS as ordinary authority. Only the designated state-manager closeout and designated fresh validation session are authorized until this hold is removed or the prior legacy directive is restored.
```

- **PASS**: End the migration session, run designated fresh validation under hold/exclusivity, positively verify Mode 1, explicitly enabled-and-eligible Mode 2, critical notification, and deliberate known-entry retrieval without markdown; remove the hold, verify ordinary adopted instructions, freeze legacy sources, and release exclusivity.
- **Governed FAIL**: Keep hold/exclusivity, restore and verify prior non-adopted status, restore the exact legacy directive, then start a fresh negative session and verify no Mode 1/Mode 2/critical payload plus correct legacy guidance before release.
- **Unavailable-write FAIL**: Keep the hold, stop all project OpenCode processes, set hooks disabled, restart-verify loaded config/no payload/CP-039, and only then install emergency markdown authority. Correct status while disabled; re-enable only through another restart and fresh negative validation.

Editing config is never immediate disablement or re-enablement.

### Structural Integrity (input validation)

| # | Check | Requirement |
|---|---|---|
| 1 | **Source manifest coverage** | Query `migration_source_files` from `project_meta`. Verify EVERY manifest identity appears in exact five-field `migration_source` objects on CREATE targets or in exact readback-verified REINFORCE targets. If the manifest lists 3 files but verified targets reference 2, migration is INCOMPLETE. If no manifest exists, report distinct proven source identities and ask whether more sources exist. |
| 2 | **Count sanity — HARD FAIL** | Reconcile every expected segment to one CREATE or one readback-verified idempotent REINFORCE. `MERGE_SUGGESTED`, mismatched REINFORCE, and unaccounted segments do not count. If verified represented segments are below 80% of the preflight count, migration has FAILED; report exact gaps and do not advance status. |
| 3 | **Segment continuity** | Verify batch indexes are contiguous (0 through N-1), every emitted segment is non-empty, and inclusive line ranges account for all content-bearing source lines. Explain structural blank-line/header-only gaps; content-bearing gaps fail COMPLETE transfer. |

### Output Quality (entry validation)

| # | Check | Requirement |
|---|---|---|
| 4 | **Spot checks** | Select N targets (minimum 5) at random. Verify verbatim content, exact five source coordinates, stored system hash against `expectedContentHash`, and reasonable classification. Quote a distinctive phrase from source and target for each. |
| 5 | **Temporal check** | Entries from explicitly dated sections have grounded `valid_at`; inferred/absent dates remain NULL unless justified. Report the ratio and every inference/uncertainty in the migration report—do not require unsupported metadata keys. |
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
| 10 | **Migration report** | Produce a migration report covering: every segment's CREATE / verified-REINFORCE / collision / MERGE disposition; target IDs and exact hash/readback evidence; totals by type and injection_priority; ALWAYS_LOADED list; embedding and temporal summaries; section distribution; warnings, review flags, and failed checks. Present it to the user. |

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

5. **Entry creation**: Write extracted insights as ordinary SAMS entries using the same classification heuristics and confidence table. The five-field CP-065 `migration_source` object is Markdown-only. Do **not** pass `migration_source: 'session_history'`, `source_session_id`, or `source_message_range` as though this CP made them executable fields. Preserve session IDs/message ranges in the bootstrap report and user review; persistent structured session-history provenance requires a separately designed supported contract.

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
4. **Reconciliation verification**: Coverage and search checks prove changed sections were processed. Before adoption closeout, still run the full ten-check gate; reuse prior evidence where unchanged, but do not waive any check.
5. **Restore authority**: Complete the ten checks and exclusive State Transition Hold closeout above. `state_source` remains compatibility metadata and is never the behavioral authority switch.

---

## First-Time Legacy-Markdown Agent-State Annex and Historical CP-060 Evidence

This annex applies when first migrating legacy Agent-State material whose identity vocabulary predates the current agents. It preserves historical evidence without misassigning it.

### Director-governed scope

The user or authorized director determines the migration objective and identity mapping. State-manager executes the interpretive migration; it does not unilaterally redefine who historical evidence is about.

### Preservation is not activation

Preserving historical wording, prior identifiers, and provenance does not make those identifiers current. Keep factual historical narrative intact. Any new structured correction is a separate migration that must load `/sams-calibrated-sqlite-migration` and obtain fresh authority.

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

### CP-060 historical runtime fence (retired)

**CP-060 Rev12 is complete and `APPLIED`. DO NOT rerun or roll back CP-060.** Rev11 and Rev12 executable authorities are consumed; retained plans, CLIs, launchers, packages, and records are evidence only. The archived CP-060 proposal and committed production evidence preserve the no-rerun record; no CP-060-specific migration skill remains active. CP-065 changes only the forward Markdown provenance write path; it does not reopen CP-060 or change session-bootstrap, fallback-reconciliation lifecycle, or authority-transition behavior.

Rev11's unexecuted semantic design had identified `state-model:374` as a bounded legacy-tag-only preimage and `state-model:486` as a bounded unequal stored/normalized-hash preimage. It had proposed exact field guards, Principal-GPT director attribution, and a 32-disposition semantic universe. The proposed semantic digest `5b3b65a3785f9ae12d0e01b0d49473e54bff0cd17354e2475034cc2f0e64f5df` was audit-rejected, and **none of those semantic actions ran**. They confer no present authority to change tags, subjects, hashes, profiles, attribution, or state entries.

The historical Rev8 census had found twelve protected Partner-GPT structured rows, and a separate non-authoritative appendix had preserved profile evidence for review. Those artifacts remain evidence only.

Rev12 ultimately changed only 138 plan-bound `session_agents.agent_id` cells through the structured-only route; it performed no semantic, narrative, Performance Pattern, or profile migration. Both CP-060 CLI entrypoints and all three launchers are now hard-retired before database or result access. Later cognitive evolution uses ordinary state-manager governance. An unrelated future data migration loads `/sams-calibrated-sqlite-migration` and establishes fresh authority.
