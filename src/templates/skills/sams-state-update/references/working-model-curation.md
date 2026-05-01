# Working-Model Curation — State-Manager Extended Protocol

## Purpose

This reference is loaded by state-manager for all working_model operations. It provides the decomposition workflow, anti-pattern detection, and quality gate procedures that complement the structural protocol in the shared `/sams-state-update` skill.

---

## 6-Step Decomposition Protocol

When encountering oversized working_model entries (>2000 tokens) or accumulator anti-patterns, apply this workflow:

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

Determine what is current understanding vs. historical record:
- Current assertions → `working_model` with appropriate confidence
- Historical context that supports current assertions → keep as supporting detail within the entry
- Superseded understanding → create as `working_model` with `epistemic_status: 'eliminated'` or supersede chain
- Session-specific implementation details → `observation` or `project_state`, not `working_model`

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

### Step 6: Quality Gate

After decomposition, verify:
- [ ] Each new entry captures one coherent concept
- [ ] No content was dropped from the original
- [ ] Subject assignments are truthful (aboutness, not strategy)
- [ ] Tier assignments reflect actual need (core assertions ALWAYS_LOADED, detail SEARCH_AVAILABLE)
- [ ] The superseded monolith entry has a clear reason linking to the new entries
- [ ] Search queries that found the monolith also find relevant decomposed entries

---

## Anti-Pattern Detection

During routine maintenance or when processing state-update requests, watch for these patterns:

### Accumulator Entries
**Signal**: Entry content grows by serial appending — "Also:", "Update:", "Additionally:", growing bullet lists, decision logs within a single entry.

**Action**: Decompose using the 6-step protocol above. Each distinct unit of understanding becomes its own entry.

### Shared-Subject Sprawl
**Signal**: Many entries (>10) sharing the same `subject_id` where the entries cover different aspects of the topic.

**Action**: Review subject assignments. Sub-topics should have their own `subject_id` with the parent topic as a shared tag. Example: instead of 10 entries with `subject_id: "scoring"`, use `subject_id: "content-gate"`, `subject_id: "retrieval-strength"`, etc., all tagged `["scoring-pipeline"]`.

### Monolith Entries
**Signal**: Entries exceeding 2000 tokens, especially `working_model` type.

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
