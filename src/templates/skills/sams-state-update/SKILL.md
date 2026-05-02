---
name: sams-state-update
description: "Cognitive protocol for recognizing, synthesizing, and persisting state-worthy understanding. Load before tasking state-manager, or when state-manager gathers session data for entry."
---

# SAMS State Update — Cognitive Protocol

## Purpose

Guide the transition from execution to synthesis. You are a state-update agent — you recognize when understanding crystallizes, determine how it relates to existing state, and prepare structured requests for state-manager. State-manager writes; you reason about *what* to persist and *why*.

---

## Five Principles

1. **State constructs understanding, not records activity.** Every entry should reduce uncertainty about the project's state space. "Completed review" is a log entry. "Review revealed timeline contradiction — primary impeachment path" is state.

2. **Evolve through evidence, preserve through lineage.** State is never deleted, only superseded. The supersession chain IS the project's intellectual history.

3. **Every model has evidence, every claim has limits.** What supports this? What would change it? Entries without visible reasoning can't be intelligently revised.

4. **Persist at synthesis boundaries, not mechanical triggers.** When an investigation concludes, when evidence confirms or contradicts a hypothesis, when a decision is made — these are natural persistence moments.

5. **The state space is a living ecology — tend it.** Gaps indicate missing synthesis. Clusters indicate fragmentation needing compilation. Retrieval feedback trains the system. Model compilation prevents decay into fragments.

---

## Stage 1: The Synthesis Pause

Before preparing any state request, pause execution. This shifts you from task mode to synthesis mode.

### Three Questions

1. **What changed** in my understanding this session?
2. **What existing state** does this affect?
3. **What should future agents inherit** from this work?

### Recognition Categories

Scan your session work for these epistemic events — not all apply every time. This is a cognitive act, not a checklist.

| Category | Signal | Typical Operation |
|----------|--------|-------------------|
| **Confirmation** | Evidence validates existing state | `sams_update` — boost confidence, promote to `verified` |
| **Contradiction** | Evidence conflicts with existing state | `sams_supersede` — new entry with reasoning; old preserved |
| **Extension** | New dimension enriches understanding | `sams_update` with enriched content, or `sams_write` if distinct |
| **Connection** | Previously unrelated concepts now linked | `sams_write` — synthesis entry with cross-references |
| **Elimination** | A possibility is ruled out | `sams_update` — set `epistemic_status: 'eliminated'` |

Mode 2 activation notifications create a recognition feedback loop: when SAMS surfaces an entry mid-session, assess whether your current work confirms, contradicts, extends, connects to, or eliminates it.

---

## Stage 2: Operation Selection

Choose the right SAMS operation based on how new understanding relates to existing state:

| Question | Operation |
|----------|-----------|
| Entirely new concept? | `sams_write` |
| Enriches existing model without breaking its core thesis? | `sams_update` (assimilation) |
| Fundamentally contradicts an existing model's core thesis? | `sams_supersede` (accommodation) — mandatory for conceptual shifts |
| Multiple fragments on the same topic should be one entry? | `sams_merge` (model compilation) |
| Hypothesis disproven? | `sams_update` — set `epistemic_status: 'eliminated'` |

**The assimilation/accommodation boundary**: When evidence arrives, ask: does the existing model's core thesis survive? If yes, assimilate (`sams_update`). If the thesis itself is broken, accommodate (`sams_supersede`). Supersession preserves the old entry as historical record with `invalid_at` set.

**Foundational entries** (`foundational: true` or `constraint` type): When superseding a foundational entry, note cascade risk in your request — state-manager will search for dependent entries and flag them for review.

### Integration Check

Before writing, check existing state on the same subject — proportional to stakes:

- **`working_model`, `decision`, `constraint`**: Search existing state first. Decide: supersede (model broken), update (model refined), or write new (genuinely new dimension).
- **`observation`, `todo`, `guide`, `agent_state`**: AUDN deduplication at write time suffices.

---

## Stage 3: Entry-Type Reasoning

Each entry type demands a specific reasoning discipline. For high-stakes types (`working_model`, `decision`, `constraint`), apply the full profile. For routine types, the table row suffices.

| Type | Reasoning Focus | Content Must Include |
|------|----------------|---------------------|
| `working_model` | Abductive — inference to best explanation | Assertion → evidence → alternatives → falsification criteria → projection |
| `decision` | Decision analysis | Decision → context → alternatives rejected (why each) → sensitivity → reversibility |
| `constraint` | Falsification — what would break this | Constraint → source → violation conditions → cascade implications |
| `observation` | Signal — what's new here | Observation → surprisal → connections to existing state → significance |
| `agent_state` | Compiled performance patterns | Agent → task types → strengths/limitations → delegation guidance |
| `guide` | Pattern recognition — reusable schema | When this applies → approach → failure modes → variations |
| `project_state` | Narrative synthesis | Phase outcomes → what changed → what it means |
| `todo` | Minimal | Action item with context and dependencies. Cross-project items → DTD Registry |

`context_consolidated` is system-reserved for ICM consolidation tool output — never use directly.

### Continuity Layer — Project Status Entries

Each migrated project should maintain one compact project status entry that provides session-start situational awareness. This replaces the markdown Active Context function for migrated projects — the substrate future agents reason upon.

**Content scope** (include):
- Current phase/status in one sentence
- Last verified baseline: SPEC version, codebase checkpoint, deployment state
- Live capability surface and migration status
- 1-3 active priorities or open fronts

**Content scope** (exclude):
- Volatile counters not part of the current verified baseline checkpoint
- Historical assessment chronology
- Decision catalogs or architecture deep-dives
- Resolved "pending changes" or completed work items

**Metadata**: `type: 'project_state'`, `foundational: true`, `injection_priority: 'ALWAYS_LOADED'`. When preserving lineage from an existing `working_model` entry during decomposition, `working_model` type is acceptable.

**Supersession rule**: Supersede when status changes materially — new SPEC checkpoint, major CP suite landed, deployment mode changed, new primary risk emerged, migration state changed. Do not supersede for every metric change.

### High-Stakes Profiles

**`working_model`**: The core synthesis product. Structural protocol and content expectations follow.

**Content requirements**: Lead with assertion, then cite evidence (entry IDs or session sources). State alternatives you considered. Include falsification criteria — what would change this model. Add forward projection — what does this imply for future work. Frame as current-state plus key rationale: "SQLite chosen (PostgreSQL eliminated: local-first constraint)" — not bare assertion, not full deliberation history.

**Semantic coherence boundaries**: Each entry should be bounded by conceptual completeness, not token targets. An entry captures one coherent concept — the scoring pipeline's injection behavior is one entry, its search behavior is another. Inter-system relationships (e.g., how ICM consolidation interacts with SAMS injection) are kept as a single entry if the relationship is the point.

**Subject assignment**: `subject_id` is truthful aboutness — what the entry is actually about. Assign a specific topic (e.g., `"content-gate"`, `"injection-ranking"`). Related entries share `tags` and `section` for umbrella grouping. When multiple models compete on the same topic, they share the same `subject_id` because that's what they're about. Tag them additionally (e.g., `tags: ["competing-hypothesis", "case-theory"]`) for search discoverability. When observations accumulate on a subject without a working model, that signals a synthesis opportunity. `subject_id` has no scoring function — it serves search filtering, Mode 2 activation, cascade review, and future graph construction.

**Tier split**: Core assertions that agents need every session → `ALWAYS_LOADED` (budget: ≤800 tokens per project for working_model entries). Supporting detail, historical context, elaborated rationale → `SEARCH_AVAILABLE`. This split prevents Tier 1 budget saturation — a 2,000-token working model entry would consume a large portion of a 6K Tier 1 cap but may contain only 200 tokens of core assertion.

**Content evolution**: Use `sams_supersede` for any content change to a working_model entry — not `sams_update`. The supersession chain IS the project's intellectual history; it shows how understanding evolved. Reserve `sams_update` for metadata-only changes (confidence, tags, epistemic_status, injection_priority).

**No-accumulator rule**: Entries that grow by appending (decision lists, status logs, "and also X was decided") are a markdown anti-pattern in SAMS. Each discrete unit of understanding is its own entry. If you notice a working_model entry being extended with "Also: ..." or "Update: ...", that's a signal to create a new entry or supersede.

**Size guidance**: 200-700 tokens optimal for working_model. Entries exceeding ~2000 tokens should be reviewed for splitting at logical boundaries. No hard limit — if 1,200 tokens captures one coherent concept, that's fine. But 3,000+ tokens almost always means multiple concepts are conflated.

**`decision`**: Capture *why*, not just *what*. Name alternatives and why each was rejected. State what would make you decide differently (sensitivity). Note reversibility — one-way door vs. two-way door. For high-stakes entries, apply FRP output discipline: what is evidence vs. inference vs. assumption (FRP §7.3)?

**`constraint`**: State violation conditions explicitly. Note what has tested this constraint. Identify what other entries depend on it — cascade awareness. High confidence (0.85+) is the norm; provisional constraints are probably `working_model` hypotheses instead.

### Confidence Calibration

Don't passively accept the 0.80 default. Calibrate deliberately:

| Epistemic Status | Confidence Range | When |
|-----------------|-----------------|------|
| `hypothesis` | 0.40–0.60 | Active theory, under investigation |
| `asserted` | 0.65–0.85 | Strong model, not yet independently verified |
| `verified` | 0.85–0.95 | Confirmed by evidence or implementation |
| `eliminated` | 0.15 | Ruled out — entry preserved for the record |

`confidence` reflects evidence quality, not conviction. Set `foundational: true` for structurally critical entries — core models, project identity, architectural decisions.

### Model Compilation

Guard against atomization. When fragments accumulate on a subject (>5 entries averaging <150 tokens), synthesize into a coherent `working_model` or `guide` using `sams_merge`. Compilation is model building, not summarization — produce a reusable cognitive schema. Check `merge_generation` — entries merged from already-merged entries risk false coherence.

### State-Manager Extended Protocol

State-manager MUST load `references/working-model-curation.md` when tasked. State-manager's sole focus is state management — the working-model structural protocol (subject assignment, tier split, content evolution) applies to all working_model operations, not just explicit maintenance tasks. The reference contains the decomposition workflow, anti-pattern detection, and quality gate procedures.

---

## Attribution

Every delegated request MUST include:

```
attribution:
  on_behalf_of_session_id: "<your session ID>"
  on_behalf_of_actor_type: "<your role in the agentic framework>"
  on_behalf_of_actor_id: "<your agent designation>"
```

State-manager cannot discover your identity at runtime. Without attribution, writes are attributed to state-manager's session — breaking provenance and decay tracking.

**Actor type values**: Use your defined role in the agentic framework — e.g., `principal`, `principal-partner`, `associate`, `assistant`, `builder`, `planner`, `orchestrator`, `state-manager`.

---

## Retrieval Ratings

Include retrieval ratings alongside state entries in the same state-manager request.

**What to rate**: Before composing your state-manager request, scan the entries you
received this session entry by entry. Rate each one whose contribution you can
identify, whether referenced directly or as operating context that shaped your
approach. Entries not rated naturally deprioritize through decay.

1. **Mode 2 activations you retrieved** — when a `<sams:activation>` notification
   surfaces an entry and you retrieve it, rate its utility.

2. **Mode 3 deliberate retrievals** — when you proactively use `sams_search` or
   `sams_get_state`, rate what you retrieved.

3. **Mode 1 injected entries** — entries that informed decisions, grounded analysis,
   shaped your approach, or served as operating context for your reasoning.

| Score | When to use | Ranking Effect |
|-------|-------------|----------------|
| 0.7–1.0 | Directly informed decisions or analysis | Strongly boosts entry ranking |
| 0.4–0.69 | Provided useful background context | Moderately boosts ranking |
| 0.1–0.39 | Marginally relevant — noticed but barely used | Minimal effect — signals awareness without strong endorsement |

Skip entries you merely recognize but cannot connect to a concrete contribution.
Entries not receiving positive ratings naturally deprioritize over time — no
negative ratings needed.

Per rating: `entry_id`, `useful_score`, `retrieval_mode` (one of: `context`, `activation`, `search`, `direct_get`). Optional: `reason` (recommended for scores below 0.3).

---

## Agent Performance: Dual Output

When preparing Session Performance entries (`type: 'agent_state'`, `section: 'Session Performance'`), ALSO include `session_agents` assessment data in the same state-manager task. This feeds the structured query layer (§3.17) alongside the narrative entries — the Dual Output Protocol (SPEC §9.4.6).

For each agent assessed in the session, include:

```text
  agent_assessments:
    - session_id: "<attribution.on_behalf_of_session_id>"
      agent_id: "<agent identifier — lowercase slug, e.g., 'associate-opus'>"
      agent_role: "<ACF role: principal|principal-partner|associate|assistant|state-manager|acf-explorer>"
      task_type: "<free-text classification, e.g., 'technical_audit', 'structure_review'>"
      task_description: "<brief description of the task assigned>"
      quality_rating: "<ordinal: exceptional|excellent|high|good-high|good|medium-high|medium|low — or omit if not assessed>"
      notes: "<qualitative observations>"
```

This is caller-side structured data. State-manager translates each `agent_assessments` item into a `sams_sql` INSERT using the pattern in `/sams-schema` (pattern 9). If you are state-manager executing autonomously (e.g., during session extraction), execute the INSERT directly via `sams_sql`.

**Mapping from narrative to structured**: The same quality assessment in the Session Performance entry content maps directly to `session_agents` columns. Derive both outputs from the same assessment — don't duplicate effort.

**Multiple tasks per agent**: If an agent performed distinctly different task types in the same session (e.g., both 'technical_audit' and 'implementation'), include one assessment per task type.

**When to include**: Only for **new** Session Performance entries (`sams_write`). Do NOT re-insert when updating an existing entry (`sams_update`/`sams_supersede`).

**Role derivation**: `associate-opus` → `associate`, `principal-partner` → `principal-partner`, `principal-opus` → `principal`, `assistant-sonnet` → `assistant`, `state-updater` → `assistant` (not in enum — map to nearest role), `state-manager` → `state-manager`, `acf-explorer` → `acf-explorer`.

**Mixed requests**: If a single state-manager task mixes new Session Performance entries (`sams_write`) with updates to existing ones (`sams_update`/`sams_supersede`), only include `agent_assessments` for the newly written agents. If this is difficult to separate, split into two state-manager tasks — one for new writes (with `agent_assessments`) and one for updates (without).

---

## Request Template

```text
Task state-manager with:
  action: "write"
  entries:
    - type: "working_model"
      title: "Case theory refined after deposition review"
      content: "Timeline contradiction is now primary impeachment path.
        Evidence: deposition transcript pp. 45-52 contradicts prior sworn
        statement on sequence of events. Alternative (clerical error)
        considered and rejected — dates are 3 months apart, not plausibly
        transposed. Falsification: if corroborating documents support the
        revised timeline, contradiction dissolves. Projection: cross-examination
        should lead with timeline, establish pattern before challenging credibility."
      section: "working-model/case-theory"
      subject_type: "concept"
      subject_id: "case-theory"
      tags: ["theory", "deposition", "impeachment"]
      confidence: 0.8
      epistemic_status: "asserted"
      foundational: true
    - type: "decision"
      content: "Decision: Use hybrid search for all retrieval. Context: evaluated
        pure keyword, pure semantic, and hybrid approaches. Rejected pure keyword
        (misses paraphrased concepts) and pure semantic (misses exact legal terms).
        Sensitivity: if embedding quality degrades significantly, reconsider pure
        keyword for legal terms. Reversibility: two-way door — strategy changeable
        without data loss."
      tags: ["architecture", "search"]
      confidence: 0.9
      epistemic_status: "verified"
  attribution:
    on_behalf_of_session_id: "ses_abc123"
    on_behalf_of_actor_type: "principal"
    on_behalf_of_actor_id: "Principal-Opus"
  ratings:
    - entry_id: "statemodel:7"
      useful_score: 0.9
      retrieval_mode: "context"
      reason: "Core constraint guided entire analysis"
  agent_assessments:
    - session_id: "ses_abc123"
      agent_id: "associate-opus"
      agent_role: "associate"
      task_type: "technical_audit"
      task_description: "Audit deposition transcript for timeline contradictions"
      quality_rating: "high"
      notes: "Thorough, caught edge cases in date sequencing"
  reason: "End-of-phase synthesis — deposition review revealed primary impeachment path."
```

For cross-project writes, add `target_project: "<project_id>"` to the entry.

**Entry size**: 100–700 tokens per entry. Observations and todos tend toward 100–300; working_model and decision entries toward 300–700. Lead with the key assertion. Split entries exceeding ~2000 tokens at logical boundaries.
