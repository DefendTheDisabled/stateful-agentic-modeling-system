# Working-Model Curation — State-Manager Extended Protocol
Edited by: Partner-Opus 2026-11-14T19:18-06:00 — CP-stm-129/130/131 first landing (session 5 overlay); earlier history is in Git.

## Purpose

This reference is loaded by state-manager for all working_model operations. It provides the decomposition workflow, anti-pattern detection, and quality gate procedures that complement the structural protocol in the shared `/sams-state-update` skill.

---

## Pre-Decomposition Triage

Before applying the 6-Step Decomposition Protocol to an existing entry, triage its content against the current state ecosystem. This prevents creating entries that duplicate existing focused coverage.

Exact sections `project-identity`, `project-status` and `standing-decisions` are long by design: `sams_status` counts their entries above 2000 tokens separately, without listing them as oversized. Length alone is not a decomposition cue for those sections; other curation classes still apply. Backbone working models have no section-based exemption.

### Step A: Coverage Inventory

Search existing entries by type and section to understand what focused entries already exist on the monolith's topics. The question is: "If I split this monolith into atoms, which atoms already exist as newer entries?"

Use `sams_search` with topic keywords, type, section, tags, and `subject_id` filters. Migration-era monoliths often have weak or null `subject_id` — search by topic content, not just metadata. Many monolith sections may have been superseded by newer entries written during organic session work — writing atoms for already-covered content creates duplicates.

### Step B: Fact Verification

Verify factual claims in the entry against authoritative sources before deciding disposition:
- Codebase state: version numbers, test counts, file counts, dependency versions
- Git history: when changes were made, what commits represent
- Session history: what was actually decided vs. what the entry claims
- Other entries: whether assertions are contradicted by newer state

Be exacting — verify. Migration-era entries may contain facts that were accurate at migration time but have since been superseded by development.

### Step C: Four-Way Classification

Classify each conceptual unit within the monolith:

| Classification | Meaning | Disposition |
|---------------|---------|-------------|
| **Factually stale** | Claims that are now wrong (version numbers, removed features, old status) | Do not preserve — corrected facts belong in the project status entry or newer focused entries |
| **Historical record** | Accurate account of where the project was at a point in time | Evaluate: if the historical context informs future work, preserve as `SEARCH_AVAILABLE` observation or project_state. If purely archival, let die in supersession lineage. |
| **Duplicated** | Content already captured by newer focused entries | Do not create new atom — the content is already in the system |
| **Current and unique** | Still accurate, not covered elsewhere | Create focused entry via decomposition protocol |

### Classification Precedence

If a unit fits multiple categories, split it smaller before classifying. If it cannot be split further, apply this precedence:
1. **Factually stale** if the claim would mislead future agents about current reality.
2. **Duplicated** if a newer active entry already captures the same usable understanding.
3. **Historical record** if the unit is accurate about a past state and explains how understanding evolved.
4. **Current and unique** only if it remains accurate, useful, and not already covered.

Factually stale content may still yield a historical or methodology entry if the lesson is durable — preserve the lesson, not the obsolete claim.

### Step D: Proceed to Decomposition

Apply the 6-Step Decomposition Protocol (below) only to content classified as "current and unique." The triage results inform Step 2 (Relationship Extraction) and Step 3 (Historical Triage) of the decomposition protocol.

## 6-Step Decomposition Protocol

When encountering ordinary oversized working_model entries (>2000 tokens) or accumulator anti-patterns, apply this workflow:

### Step 1: Topic Identification

Read the entry content and identify distinct conceptual units. Each unit should answer a single coherent question. Signs of multiple topics:
- Paragraph breaks with topic shifts
- "Also:", "Additionally:", "Update:" markers
- Multiple falsification criteria addressing different claims
- Distinct decision/rationale pairs embedded in one entry

### Step 2: Relationship Extraction

Map how the identified topics relate to each other and to existing state:
- Which topics depend on each other? (Keep together or link via subject_id/tags)
- Which are independent assertions? (Split into separate entries)
- Which reference external entries? (Note entry_id cross-references in content)

### Step 3: Historical Triage

Determine what is current understanding vs. historical record. Not all old content is stale — some records preserve how understanding evolved, which informs future work:

- **Current assertions** → `working_model` with appropriate confidence
- **Historical context that supports current assertions** → keep as supporting detail within the entry
- **Superseded understanding** → create as `working_model` with `epistemic_status: 'eliminated'` or supersede chain
- **Session-specific implementation details** → `observation` or `project_state`, not `working_model`
- **Methodology lessons** → patterns learned from the work itself (e.g., "integration testing catches what spec review cannot"). Use `guide` when the point is how to approach a class of problems; use `working_model` when the point is a current explanation, hypothesis or model of a subject. Both can evolve as their grounds change.
- **Content that dies in lineage** → content already covered by newer focused entries, or factually stale status that has no historical value. This content is preserved in the superseded entry's lineage chain and does not need a new entry.

### Step 4: Subject Assignment

Apply truthful aboutness — what is each decomposed entry actually about?
- One `subject_id` per entry (the entry's primary topic)
- Use `tags` for cross-cutting concerns (e.g., `["scoring-pipeline", "phase-1"]`)
- Use `section` for hierarchical grouping (e.g., `"working-model/relevance-engine"`)
- `subject_id` has no scoring function — assign based on what the entry is about, not strategy

### Step 5: Execution Order

When decomposing a monolith entry into multiple entries:
1. Create all new entries first (via `sams_write`)
2. Verify new entries are searchable (quick `sams_search` check)
3. Supersede the monolith entry last (via `sams_supersede`, referencing the new entries in the reason)

This order ensures no content is lost if the process is interrupted.

When creating atoms from an existing monolith state entry, pass `source_entry_id=<monolith entry_id>` on each `sams_write`. This records a `state_lineage` edge from every atom back to the monolith, preserving provenance for false-coherence and cold-entry audits. Also pass `skip_audn: true`: atoms are intentionally similar to subsets of the monolith, so AUDN may otherwise return `REINFORCE` or `MERGE_SUGGESTED`; if no entry is created, no lineage edge can be recorded. Retire the monolith separately after atom creation and verification, either by archiving it or by superseding it with a clear decomposition/triage summary.

### Step 6: Quality Gate

After decomposition, verify:
- [ ] Each new entry captures one coherent concept
- [ ] No current-and-unique content was dropped (stale, duplicated, and lineage-only content is accounted for by triage disposition, not preserved as new entries)
- [ ] Subject assignments are truthful (aboutness, not strategy)
- [ ] Pins reflect the explanatory backbone, individual standing limits and standing hazards/reminders; part-specific detail stays SEARCH_AVAILABLE. Apply State-Manager's Session-start model curation; preserve coherent understanding and qualifications, not a former per-model Tier-1 cap.
- [ ] The superseded monolith entry has a clear reason linking to the new entries
- [ ] Each atom created from an existing monolith includes `source_entry_id=<monolith entry_id>` and records lineage back to the monolith
- [ ] Search queries that found the monolith also find relevant decomposed entries
- [ ] Successor metadata: set tags, triggers and title in sams_supersede when the monolith's no longer fit (retitle if the old title states a status), and pass the successor's compact_summary in the same call; check successor_metadata and compact_summary_status ('pending' calls for a summary via sams_update).
- [ ] Supersession reason includes a triage summary: which conceptual units became new entries, which were duplicated, which were stale, and which remain only in lineage

---

## Anti-Pattern Detection

During routine maintenance or when processing state-update requests, watch for these patterns:

### Accumulator Entries
**Signal**: Entry content grows by serial appending — "Also:", "Update:", "Additionally:", growing bullet lists, decision logs within a single entry.

**Action**: Where the entry holds where a piece of work stands (a front's entry) and has grown by closed phases, cut those back first (state-manager's Session-start model curation, item 2); a new entry is for a part that answers a different question. Otherwise decompose using the 6-step protocol above. Each distinct unit of understanding becomes its own entry.

### Shared-Subject Sprawl
**Signal**: Many entries (>10) sharing the same `subject_id` where the entries cover different aspects of the topic.

**Action**: Review subject assignments. Sub-topics should have their own `subject_id` with the parent topic as a shared tag. Example: instead of 10 entries with `subject_id: "scoring"`, use `subject_id: "content-gate"`, `subject_id: "retrieval-strength"`, etc., all tagged `["scoring-pipeline"]`.

### Monolith Entries
**Signal**: Ordinary entries exceeding 2000 tokens, especially `working_model` type; the exact long-by-design sections above are not flagged for length alone.

**Action**: Apply the 6-step decomposition. If the entry truly captures one coherent concept at 2000+ tokens, it may be acceptable — but verify by checking whether the concept has internal boundaries.

### Stale Synthesis
**Signal**: `working_model` entry with low retrieval ratings or zero Mode 2 activations over many sessions, but the topic remains active in session work.

**Action**: The entry's framing may have drifted from how agents actually think about the topic. Search for recent session references to the same subject. Consider superseding with a refreshed synthesis that better matches current understanding.

---

## Integration with Maintenance

These checks integrate with the standard maintenance candidates in the state-manager instructions:

- **Model compilation** identifies fragments → curation prevents creating new fragments
- **Oversized entries** check triggers → decomposition protocol provides the workflow
- **Accumulator detection** check triggers → anti-pattern section provides detection signals
- **Cold-entry audit** may surface entries that need curation → stale synthesis pattern applies
