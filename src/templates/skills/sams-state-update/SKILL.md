---
name: sams-state-update
description: "Recognize and synthesize state-worthy understanding for persistence. Load before tasking state-manager. State-manager loads it only where its instructions name it: extracting from session history, upkeep items, derivations, working_model or guide writes."
---

# SAMS State Update — Cognitive Protocol
Edited by: Partner-Opus 2026-11-14T19:18-06:00 — CP-stm-129/130/131 first landing (session 5 overlay); earlier history is in Git.

## Purpose

Guide the transition from execution to synthesis. Directors decide what understanding should be persisted. A state-update agent recognizes when understanding crystallizes, determines how it relates to existing state, and prepares structured requests. State-manager is the normal manager/executor and sole markdown-state writer; it is not the sole cognitive authority.

---

## Five Principles

1. **State constructs understanding, not records activity.** Every entry should reduce uncertainty about the project's state space. A completed review can establish a new baseline or close an obligation; capture that significance, not just the activity.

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
3. **What should future agents inherit** from this work, and what will it help them understand or decide?

Form state around that contribution in relation to what the project already holds. Include obligations, ownership, dependencies and status when they matter to that understanding. Use adequate CPs or plans for execution detail; state can explain their significance without repeating the dispatch. A useful synthesis can connect already-known facts, while an existing entry may already carry what is needed. Choose the appropriate evolution—or no new entry—rather than treating persistence itself as the outcome.

### Recognition Categories

Scan your session work for these epistemic events — not all apply every time. This is a cognitive act, not a checklist.

| Category | Signal | Typical Operation |
|----------|--------|-------------------|
| **Confirmation** | Evidence validates existing state | `sams_update` — boost confidence, promote to `verified` |
| **Contradiction** | Evidence conflicts with existing state | `sams_supersede` — new entry with reasoning; old preserved |
| **Extension** | New dimension enriches understanding | `sams_update` with enriched content, or `sams_write` if distinct |
| **Connection** | Previously unrelated concepts now linked | `sams_write` — synthesis entry with cross-references |
| **Elimination** | A possibility is ruled out | `sams_update` — set `epistemic_status: 'eliminated'` |

Retrieval and state-change notices create a recognition feedback loop: when you engage an entry from Mode 1 injection, a Mode 3 `sams_search`/`sams_get_state` pull, or a state-change `<sams:activation>` notice, assess whether your current work confirms, contradicts, extends, connects to, or eliminates it.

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

**Type or section changes**: give a reason for a type change. If the entry should keep or get a particular tier when its type or section changes, say so in your request.

**Cascade review**: State-Manager reviews the entries that cite an entry it changes, completes supported corrections within the state-management mandate and reports what changed and what needs the director's judgment. Include known affected entries, especially ones that may not cite it, relevant evidence and any limits on the work when requesting foundational supersession (`foundational: true` or `constraint` type) or correction of a claim known to guide other entries. A change to a much-cited entry brings a longer review; to keep a request short, say "no other writes", and State-Manager reports the revisions it found instead of making them. When State-Manager reports stale citers it left open, or a working model that a new decision or limit overtakes, direct the revision in a follow-up request, pass it to the lead of the front the report names, or accept the report; where the decision or limit itself says what the model should now say, State-Manager will already have revised the model, its thesis included, unless your request was narrowed or urgent or upkeep is on hold. To have pinned entries checked against current state, with corrections not yet carried into the entries they correct, ask for a pinned-state audit — after a front closes, or when a pinned entry proves stale — and bound it (for example "the backbone only" or "report without edits").

### Corrections

When you find a state error — wrong provenance, a stuck or corrupt field, a bad telemetry row, or an entry whose meaning or type is wrong — task state-manager to correct it, with your evidence. It chooses how, and a recovery edit needs no approval from the user; it reports each edit with its reason and audit id, and returns to you a correction it cannot justify or that would cross a user decision: bring that to the user, who decides. Keep a reported recovery edit's reason and audit id in your synthesis when it matters.

### Integration Check

Before writing, check existing state on the same subject — proportional to stakes:

- **`working_model`, `decision`, `constraint`**: Search existing state first. Decide: supersede (model broken), update (model refined), or write new (genuinely new dimension).
- **`observation`, `todo`, `guide`, `agent_state`**: AUDN deduplication at write time suffices.

---

## Stage 3: Entry-Type Reasoning

Each entry type demands a specific reasoning discipline. For high-stakes types (`working_model`, `decision`, `constraint`), apply the full profile. For routine types, the table row suffices.

Across types, retain the grounds, conditions and scope needed to understand and revise the claim. Make clear whether it records an obligation, a recommendation or a finding, and whose authority or evidence supports it. Where a material condition is uncertain, preserve that uncertainty and how it could be resolved. Cite entries as `<project>:<n>` and code as repository path and line, so the citation is found when the cited entry changes. When a statement you are asking to have recorded rests on a particular passage, give the source with it: the file or entry, where in it, and the words you relied on. A report that cites the passage carries where it came from; only what you supply with the statement is recorded as what the entry relies on. State an item's current lifecycle state — designed, approved, in field, merged — only in the entry that records it and cite that entry elsewhere, or date the statement.

When you write out an entry's full text, State-Manager starts from it and keeps its claims, but curates it as it would any entry: it may correct an error, fit the text to existing state and its own rules, or improve it. It reports each claim it added, altered or left out, with reasons. Read that report, and tell it what to restore or reverse if a change was wrong.

| Type | Reasoning Focus | Content Must Include |
|------|----------------|---------------------|
| `working_model` | Abductive — inference to best explanation | Assertion → evidence → alternatives → falsification criteria → projection |
| `decision` | Decision analysis | Decision → context → alternatives rejected (why each) → sensitivity → reversibility |
| `constraint` | Falsification — what would break this | Constraint → source → violation conditions → cascade implications |
| `observation` | Signal — what's new here | Observation → surprisal → connections to existing state → significance |
| `agent_state` | Compiled performance patterns | Agent → task types → strengths/limitations → delegation guidance |
| `guide` | Pattern recognition — reusable schema | When this applies → approach → failure modes → variations |
| `project_state` | Narrative synthesis | Phase outcomes → what changed → what it means |
| `todo` | Minimal | Action item with context and dependencies; a cross-project item goes to the registry your deployment's instructions name, otherwise to SAMS's cross-project registry through state-manager |

Metadata vocabulary: `epistemic_status` — `asserted` (default), `hypothesis`, `verified`, `disputed`, `eliminated`; `superseded` is applied by supersession. `subject_type` — `agent`, `tool`, `subsystem`, `concept`, `external_system`.

### Session-start Model and Project Status

The session-start snapshot activates purpose/fronts/limits/backbone/collaborators and a ranked index. Include affected grounds/IDs in the ordinary request; State-Manager's **Session-start model curation** defines upkeep, included unless narrowed. Each limit is a separate pinned constraint with a subject naming what it limits, never one shared subject. A limit can come from the user's own decision, the user's approval of an agent's proposal, or agents' derivation from work the user directed where the user's intent is clear: bring an agent-derived limit with its grounds and origin rather than leaving it out for want of a direct statement from the user. A one-time pass that splits a project's existing standing decisions into one entry per limit is separately scoped; `/state-migration` holds its method. Tagging, retitling or tidying limits that already have their own entries is an ordinary request.

The status is a directory shown whole in every session start: each open front's position and next step in a sentence or two, citing the entry that holds its detail — why it matters, what controls its next step, dependencies, what is settled or open, and each claim's grounds (verified, inferred or reported, as of when, with material limits) — then the decisions waiting on the user, each with its entry. Send a front's detail for its entry rather than its status line; executor chronology belongs in the supersession reason. That entry holds where the front stands, not its history: when a phase closes, send its outcome, the conditions that survive it and where its detail lives, and say that it has closed. State-manager leaves a closed phase in that form and may cut an earlier one back the same way, reporting it; if you want the account of a closed phase kept in the entry, say so.

**Status metadata**: state-manager applies the status entry's metadata. Use `verified` only for claims checked against authoritative sources; otherwise retain the supported status and qualifications.

Supersede for material status-content change, not every metric change; use ordinary update for metadata-only correction. Include affected standing-decision citations when their sources are superseded, merged or change status, with checked time advanced only after confirming each line. Unsettled scope goes to the director/user, not into a rule. Use display IDs `<project>:<n>` for the entries the status and backbone rest on; the index reads those citations from stored content even when a model yields to a summary.

Include index feedback in the ordinary request: lines that informed work, needed further entries warranting endorsement, and misleading/stale entries needing correction. **Index-line contribution uses `retrieval_mode: 'context'`**; later retrieval has its own mode. Ratings reflect contribution, not exposure/lease/rank retention; failed pulls and lines that simply did not help stay unrated. A score below 0.1 is for an entry you used that misled or was wrong; it carries no penalty, so give its `reason` and name the entry for correction as well. Ask for a current UTC-minute `startindex-YYYYMMDDTHHMMZ` only for further entries, not those already in the held model in full or summary. Modified-time/`since` listings can surface a tag renewal without content change; do not infer a recent-change event from that. No index sweep or keep-alive rating.

**Ratings follow the subject.** Ratings carry at their original times while the successor continues the question and work the old entry informed. Describe any intended change of subject in your request; state-manager applies its subject-continuity test when it writes.

**Start fit.** When state-manager's report proposes a different session-start allowance for a project, bring the proposal and its evidence to the user: the allowance is the user's decision. When the report says a Start fit notice went unassessed because the request was narrowed, read-only or urgent, deciding whether to ask for the assessment is yours.

### Maintenance upkeep

State-manager manages state between requests: after your request it may also close finished to-dos, note waiting ones, tag limits or tidy other entries it noticed. Its report names each change to what an entry claims in one line and counts the routine ones. Read those lines — they are how you catch its mistakes — and ask it to reverse any change you judge wrong. When you need more, ask it, read its session, or check the entry's history in SAMS. Answer the questions it raises; it asks only where it lacks facts, direction or authority. If you are a subagent, pass them to your caller. Its report may also name a derivation: something several entries establish together, which it wrote and marked as its own, a working model's thesis included where the records settle what it should say; an open question, one the records did not settle and it wrote as a hypothesis, or an earlier one your request bears on; or the wording it would give a model's thesis where they do not, which it asks you about. You may confirm, correct or reverse any of these in a request, and pass on to another lead what you judge its work needs now. An open question is the project's to settle: where your work answers it, say what settled it in a request, and that closes it; if it is not worth pursuing on your front, say so, and it is not put to you again. A question it only asks you in the report is not kept in state. At a change of phase you can ask it what the next phase needs drawn together that no entry states. Say when a request is urgent or should do only its own work. A dedicated session or whole-project pass it proposes needs your commission. If you will not commission it now, say so — declined, or deferred until what — and it keeps your answer as one line on the entry instead of proposing the work again; pass a proposal about another director's entry to that director. If you find an upkeep change lost something it did not report, have it add a hold line to project status ("Maintenance upkeep on hold: …") and post it on ISC; upkeep stops in that project, and state-manager reports the revisions its reviews find instead of making them, until the director who had it added removes it.

### High-Stakes Profiles

**`working_model`**: The core synthesis product. Structural protocol and content expectations follow.

**Content requirements**: Lead with assertion, then cite evidence (entry IDs or session sources). State alternatives you considered. Include falsification criteria — what would change this model. Add forward projection — what does this imply for future work. Frame as current-state plus key rationale: "SQLite chosen (PostgreSQL eliminated: local-first constraint)" — not bare assertion, not full deliberation history.

**Semantic coherence boundaries**: Each entry should be bounded by conceptual completeness, not token targets. An entry captures one coherent concept — the scoring pipeline's injection behavior is one entry, its search behavior is another. Inter-system relationships (e.g., how SAMS activation notifications interact with Mode-3 retrieval) are kept as a single entry if the relationship is the point.

**Subject assignment**: `subject_id` is truthful aboutness — what the entry is actually about. Assign a specific topic (e.g., `"content-gate"`, `"injection-ranking"`). Related entries share `tags` and `section` for umbrella grouping. When multiple models compete on the same topic, they share the same `subject_id` because that's what they're about. Tag them additionally (e.g., `tags: ["competing-hypothesis", "case-theory"]`) for search discoverability. When observations accumulate on a subject without a working model, that signals a synthesis opportunity. `subject_id` has no scoring function — it serves search filtering, Mode 2 activation, cascade review, and future graph construction.

**Backbone and detail**: Pin the working models agents here reason from — how the system works and why, including controlling trade-offs and qualifications. Part-specific detail remains `SEARCH_AVAILABLE`, reached through citations, the ranked index and search. Apply State-Manager's Session-start model curation guidance; preserve a coherent explanation.

**Content evolution**: Use `sams_supersede` for any content change to a working_model entry — not `sams_update`. The supersession chain IS the project's intellectual history; it shows how understanding evolved. Reserve `sams_update` for metadata-only changes (confidence, tags, epistemic_status, injection_priority, section, or label-only type correction).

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

State-manager loads `references/working-model-curation.md` when its request creates or restructures a `working_model` or `guide` entry, supersedes one beyond a small edit that keeps its thesis, or triages an oversized or accumulating entry. The working-model structural protocol (subject assignment, tier split, content evolution) applies to all such operations, not just explicit maintenance tasks. The reference contains the decomposition workflow, anti-pattern detection, and quality gate procedures.

---

## Attribution

Every delegated request MUST include:

```
attribution:
  on_behalf_of_session_id: "<your session ID>"
  on_behalf_of_actor_type: "<your role in the agentic framework>"
  on_behalf_of_actor_id: "<your agent designation>"
```

`on_behalf_of_session_id` is the **director** id (the session on whose behalf the write is made). Source it from your SAMS-injected **`Your session ID`** — **never** a shell variable (e.g. `$ICM_SESSION_ID`), which may not expand. The **executor** session is recorded automatically.

State-manager cannot discover your identity at runtime. Without attribution, writes are attributed to state-manager's session — breaking provenance and decay tracking.

**Actor type values**: Use your defined role in the agentic framework — e.g., `principal`, `partner`, `associate`, `assistant`, `build`, `plan`, `orchestrator`, `state-manager`.

---

## Multi-Agent State Update Protocol

When Principal orchestrates complex sessions with multiple Partner/subagent sessions, state-worthy data may exist in subagent sessions that A2A returns don't fully capture: agent performance data from direct orchestration, methodology observations, retrieval utility ratings, and design insights that emerged from the process but weren't the "answer."

Two methodologies support multi-agent SAMS updates, selected based on session structure. Ambient backend dual-write is retired. Markdown is used only when the caller explicitly establishes `markdown_legacy`, `markdown_emergency`, or `explicit_dual_write`, and state-manager remains the sole writer.

### Methodology A: Principal-First (Recommended)

Use when Principal has comprehensive session context and can establish a baseline that subagents evaluate against.

**Ordering:**

1. **Principal → state-manager → SAMS entries**: Prepare all project-state, decision, working-model, observation, guide, and agent-state requests; state-manager executes them and establishes the session's baseline coverage.
2. **Principal identifies subagent sessions** for state updates based on the selection criteria below.
3. **Subagents → caller/state-manager → SAMS entries**: Each subagent loads `/sams-state-update`, reads Principal's entries, and asks: *"What do I know from my direct work that isn't already captured?"* It returns the gap to its caller or state-manager; it does not write directly. Focus areas:
   - Agent performance detail from direct orchestration (how agents engaged with each other, quality patterns invisible in A2A returns)
   - Methodology observations specific to the orchestration approach used
   - Retrieval utility ratings for SAMS entries consumed during the session
   - Insights that emerged from the process but weren't in the A2A return
4. **Upkeep**: state-manager handles maintenance upkeep itself after its requests (Maintenance upkeep, above). Answer what it raises; a review of every entry is not an end-of-session step.

**Why Principal-first**: Subagents evaluate their contributions against what Principal already captured. This prevents duplication at source (~60% of proposed subagent entries are deduplicated by this ordering). Subagents produce fewer, higher-quality entries because they target gaps rather than covering ground Principal already holds.

### Methodology B: A2A-Filtered (Alternative)

Use when Principal-first ordering isn't practical — e.g., Principal tasks subagents to perform state updates before Principal has completed its own synthesis (collecting state data mid-session while work is ongoing), or when the session structure makes sequential ordering impractical.

Subagents limit entries to insights **not directly covered in their A2A returns to Principal**. Principal already has the A2A content in context; subagents add what's missing from it. This is a structural efficiency gate — the A2A return IS the deduplication reference, without requiring Principal to write entries first.

If a caller explicitly requests an exceptional markdown mode, route one consolidated request to state-manager; subagents never become markdown writers.

### Selection Criteria: Which Subagent Sessions to Task

Principal assesses which sessions are worth tasking based on potential merit:

| Criterion | Signal | Likely Value |
|-----------|--------|-------------|
| Multi-agent orchestration (correspondences, deep-reasoning) | Partner orchestrated 2+ Associates | HIGH — inter-agent dynamics, methodology observations |
| Complex task with deep reasoning | Partner spent significant effort on non-trivial design/analysis | MEDIUM — process insights, design reasoning |
| SPEC/CP construction or audit | Partner read many source documents, synthesized across them | MEDIUM — cross-document synthesis observations |
| Research/investigation | Partner investigated codebase or documents | LOW — output (the report) captures the value |
| Mechanical tasks (terminology updates, file edits) | Partner applied known changes | LOW — output IS the contribution |

**Diminishing returns**: Not every subagent session warrants state updates. The selection is a judgment call — task sessions where the PROCESS produced insights the PRODUCT doesn't fully capture.

---

## Retrieval Ratings

Include retrieval ratings alongside state entries in the same state-manager request.

**What to rate**: Before composing your state-manager request, scan the entries you
received this session entry by entry. Rate each one whose contribution you can
identify, whether referenced directly or as operating context that shaped your
approach. Entries not rated naturally deprioritize through decay.

1. **Mode 3 deliberate retrievals** — when you proactively use `sams_search` or
   `sams_get_state`, rate entries that **actually informed your work**; if a search or
   direct-get returned entries you didn't use, leave them unrated.

2. **Mode 1 injected entries** — entries that informed decisions, grounded analysis,
   shaped your approach, or served as operating context for your reasoning.

3. **State-change `<sams:activation>` notices** — rate an entry the notice led you to
   retrieve or materially use, by its actual contribution; a notice you only
   observed, or a retrieval that did not help, receives no rating.

| Score | When to use | Effect |
|-------|-------------|--------|
| 0.7–1.0 | Directly informed decisions or analysis | Counts as rated useful (below) |
| 0.4–0.69 | Provided useful background context | Counts as rated useful, the same as 0.7–1.0 |
| 0.1–0.39 | Marginally useful in a concrete way — not mere recognition | Recorded only |
| below 0.1 | You used it and it misled, or was wrong, in this use — not merely unhelpful | Recorded only; no penalty, and it does not correct the entry. Give a `reason`, and ask for the entry's correction |

A rating of 0.4 or more counts as rated useful: for a limited time it helps the entry reach later sessions' starts and related-entry discovery. Higher scores within that band add nothing further.

For **deliberate pulls** (Mode 3), reserve ratings for entries that changed the work
(≥0.7 typical); don't apply the 0.4–0.69 "background" band to a pull that only gave
background — that would count the entry as rated useful, and pair it in related-entry
discovery, on weak evidence.

Skip entries you merely recognize but cannot connect to a concrete contribution.
Entries left unrated receive no new evidence, and a rating counts in the rated-useful
list only for a limited time — use ratings for genuine contribution, not mere
visibility. A rating measures usefulness; it is not how SAMS corrects state. Reserve
`useful_score < 0.1` for entries you used that were wrong or misleading, and ask for
them to be corrected (updated, superseded or marked disputed); a low score alone does
not correct the entry. Failed pulls, and entries that simply did not help, stay unrated.

Per rating: `entry_id`, `useful_score` (0.0–1.0), `retrieval_mode` (one of: `context`, `activation`, `search`, `direct_get`). Optional: `reason` (recommended for scores below 0.3; give it whenever the score is below 0.1, since state-manager's check of the entry starts from it).

For an entry found on a `sams_search` page, add to the `reason` that page's `search_ref` and who used the entry — you, or the subagent whose use you relay (its session ID and agent) — so the rating can be traced to the search that supplied it. Leave them out when you do not have them; the rating stands either way.

**SAMS check lines.** Forward `stale` and `unfindable` lines — your own and those your subagents returned, tagged as your SAMS check instructions say — verbatim under `SAMS check reports:`. Send a `misled` line as a rating request, not as a report line: below 0.1, the line from `misled:` on as its `reason`, the agent that wrote it as who used it, and `retrieval_mode` from its `via` (start → `context`, notice → `activation`, search → `search`, fetch → `direct_get`). When state-manager reports an item as routed, act on it if it is your front, pass it to the lead of that front, or leave it on the console's routed list.

---

## Agent Performance: Dual Output

When preparing Session Performance entries (`type: 'agent_state'`, `section: 'Session Performance'`), ALSO include `session_agents` assessment data in the same state-manager task. This is Agent Performance Dual Output: one narrative `agent_state` entry and structured `session_agents` rows derived from the same assessment. It feeds two SAMS representations and is not backend dual-write. Leave state-manager out of performance assessments, and record your own work only as a labelled self-report in the narrative, not as a rated row: Principals and state-manager have no Collaborators cards, and a self-rating is not independent evidence. Where state-manager's handling shows something its instructions should change, say so in your next request or ask it to record an observation about its instructions.

For each agent assessed in the session, include:

```text
  agent_assessments:
    - session_id: "<attribution.on_behalf_of_session_id>"
      agent_id: "<the agent's identifier, exactly as your framework names it — e.g., 'associate-opus'>"
      agent_role: "<role your framework assigns to the assessed agent>"
      task_type: "<free-text classification, e.g., 'technical_audit', 'structure_review'>"
      task_description: "<brief description of the task assigned>"
      quality_rating: "<ordinal: exceptional|excellent|high|good-high|good|medium-high|medium|low — or omit if not assessed>"
      assessed_session: "<the session ID of the assessed agent's work (its Task ID), when you have it>"
      notes: "<qualitative observations>"
```

**Assessed session**: Name it whenever you can. It records which session's work the rating covers, from which SAMS reads which model did that work.

**Mapping from narrative to structured**: The same quality assessment in the Session Performance entry content maps directly to `session_agents` columns. Derive both outputs from the same assessment — don't duplicate effort.

**Multiple tasks per agent**: If an agent performed distinctly different task types in the same session (e.g., both 'technical_audit' and 'implementation'), include one assessment per task type. Include one assessment per assessed session too: two reviewers of the same role, or one agent's work split across sessions, each get their own.

**When to include**: Only for **new** Session Performance entries (`sams_write`). Do NOT re-insert when updating an existing entry (`sams_update`/`sams_supersede`).

**Identity**: `agent_id` is the agent's designation as your framework names it — the identifier you used to task it, which the assessed session records; not a display name or an `agent:model` label. Describe the assignment itself in `task_type` and `task_description`.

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
    - entry_id: "state-model:7"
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
      assessed_session: "ses_def456"
      notes: "Thorough, caught edge cases in date sequencing"
  reason: "End-of-phase synthesis — deposition review revealed primary impeachment path."
```

For cross-project writes, add `target_project: "<project_id>"` to the entry.

**Entry size**: 100–700 tokens per entry. Observations and todos tend toward 100–300; working_model and decision entries toward 300–700. Lead with the key assertion. Split entries exceeding ~2000 tokens at logical boundaries.
