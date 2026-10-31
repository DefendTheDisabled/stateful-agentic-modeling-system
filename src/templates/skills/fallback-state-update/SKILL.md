---
name: fallback-state-update
description: "State-manager: markdown-state protocols for confirmed `markdown_legacy`, `markdown_emergency`, or caller-explicit `explicit_dual_write`. Load after that authority is established, before markdown-state work."
---

# Fallback State Update — Markdown State Protocols
Edited by: Partner-Opus 2026-10-27T20:29-05:00 — CP-stm-109 text candidate; history and reasons are in Git.

## Purpose

Markdown-state mechanics for state-manager after the authority in Assessing Your Situation is established.

---

## Assessing Your Situation

Activate this skill only with confirmed `markdown_legacy`, `markdown_emergency`, or caller-explicit `explicit_dual_write` authority. Missing SAMS injection alone is not fallback authority. Database/config/file presence also does not choose a backend. For `explicit_dual_write`, preflight SAMS health, exact markdown paths, git status, authority, and sole-writer ownership. Write SAMS first unless explicit recovery authority declares markdown authoritative. Verify the first side before attempting the second. Report both results independently. If the first fails, do not write the second without new recovery authority; if the second fails, report the partial result and reconciliation need. Never destructively roll back a governed semantic write merely to imitate cross-backend atomicity.

State-manager is the sole markdown-state writer. Other agents identify state-worthy understanding and task state-manager with the exact mode, sources, authority, and approved paths. If authority, source freshness, or conflict disposition is ambiguous, ask rather than guess.

---

## State Files

| File | Purpose | Owner |
|------|---------|-------|
| `project-state.md` | Situational awareness, decisions, project history, working-model | State-manager |
| `agent-state.md` | Subagent performance tracking (strengths, limitations, best-for patterns) | State-manager |
| `project-state-archive.md` | Historical detail archive (created when needed) | State-manager |
| `working-model.md` | Overflow for working-model section if >8K tokens | State-manager |

Except Associate-Fresh, agents read `project-state.md` first for orientation and then every additional legacy source named by the project directive, including archive, agent-state, and working-model files when present. No single file proves the source inventory is complete.

---

## Document Structure

`project-state.md` uses these foundation sections (adapt to project needs):

```
# Project State: [Project Name]
Last Updated: [YYYY-MM-DDTHH:MM]

## Project History        ← APPEND-ONLY
## Verified Facts & Constraints
## Major Decisions        ← APPEND-ONLY
## Working-Model          ← EVOLVES
## Active Context         ← PRUNABLE
## Agent Activity Log     ← PRUNABLE
```

---

## Evolution Protocol

Different sections have different rules. Apply the correct operation to the correct section type.

### APPEND-ONLY Sections (Project History, Major Decisions)

These preserve project narrative. **Never delete historical entries.**

When a phase completes:
1. **Summarize** the completed phase: goal, outcome, key artifacts, decisions
2. **Append** the summary to Project History
3. **Condense** verbose details into compressed summaries — but never remove

### EVOLVING Sections (Working-Model)

The working-model represents current synthesized understanding. Apply:

| Operation | When | How |
|-----------|------|-----|
| **REVISE** | New evidence changes understanding | Update content, note what changed and why |
| **HYPOTHESIZE** | Tentative positions added | Mark with uncertainty: `[hypothesis]`, `[unverified]` |
| **ELIMINATE** | Possibilities ruled out | Note what was eliminated and why — elimination IS information |

These operations embody the scientific process: observe, hypothesize, test, revise.

### PRUNABLE Sections (Active Context, Agent Activity)

These track current work and can be pruned — but pruning means **archive then remove**, not just delete.

1. **Still relevant** to current work? → Retain
2. **Represents a milestone or decision?** → Summarize into Project History, then remove
3. **Just noise?** (intermediate files, tool output, mechanical details) → Remove

---

## Writing Style

State files must be **information-dense, not verbose**:
- Every sentence carries information weight
- Use tables, bullets, structure over prose
- Compress: `Decision: X. Rationale: Y` — not `After careful consideration, we decided...`
- No filler, hedging, or qualifiers
- Specificity: `Completed SPEC v1.3.2` not `Made good progress`

**The test**: Can a future agent quickly extract what they need?

---

## What to Preserve vs. Prune

| PRESERVE (summarize if lengthy) | PRUNE (delete) |
|--------------------------------|----------------|
| Phase transitions and outcomes | Intermediate drafts |
| Major decisions with rationale | Mechanical task details |
| Evolution of understanding | Verbose session logs |
| Milestone achievements | Abandoned approaches (note in history first) |
| Constraints that still apply | Superseded hypotheses (note elimination first) |
| Subagent performance patterns | Individual tool call details |

---

## Update Triggers

Update `project-state.md` when:
- A significant work session ends
- A major decision is made
- A project phase completes
- Strategy shifts occur
- Context utilization approaches compaction thresholds (~70%)

---

## Git Commit Mandate

**YOU MUST commit state files immediately after ANY update.** This is non-negotiable.

Stage only the exact state paths changed — including `working-model.md` when applicable — then commit immediately with `State update: [description]`. Never stage optional or untouched files merely because they are conventional names.

Without commits:
- State updates can be lost to compaction, errors, or session termination
- Recovery requires reconstructing from session logs (time-consuming, error-prone)
- Cross-session continuity is at risk

---

## Timestamps

Timestamps follow `/sub-datetime-protocol` — taken verbatim from verifiable sources, carrying the machine's own UTC offset.

| Data Available | Format | Example |
|---------------|--------|---------|
| Full datetime | `YYYY-MM-DDTHH:MM±hh:mm` | `2026-08-22T14:30-05:00` |
| Date only | `YYYY-MM-DD` | `2026-01-05` |

Use system clock for current time. Git commit timestamps for past events.

---

## Agent-State Protocol

`agent-state.md` tracks subagent performance to inform delegation decisions.

```markdown
# Agent State: [Project Name]
Last Updated: [YYYY-MM-DDTHH:MM]

## Performance Patterns
### [Agent Name]
- **Strengths**: [Observed capabilities]
- **Limitations**: [Observed issues]
- **Best For**: [Task types that work well]

## Session Log
| Agent | Task Type | Quality | Notes |
|-------|-----------|---------|-------|
```

Update after collaboration cycles involving subagents. Log task types, quality, and performance observations.

---

## Archiving Protocol

When detailed history becomes reference material rather than active context:

1. Identify content transitioning from active to historical
2. Prepare as self-contained section in `project-state-archive.md`
3. Replace in `project-state.md` with summary + archive reference
4. Commit both files

**Archive is append-only** — never edit old sections.

### Narrative Continuity

Preserve how the project reached its current state: phase transitions, decisions with rationale, eliminated approaches, and the evidence that changed the working model. A current snapshot without its load-bearing evolution is incomplete.

### Archive Integrity

Each archived section must be self-contained and carry a unique stable identifier, descriptive title, source/time range, and return pointer from `project-state.md`. Maintain the archive table of contents/index when present. Verify that no referenced section is missing, duplicated, or orphaned before committing.

### Evidence Freshness and Reconciliation

Read every named source and its relevant git history before editing. Prefer the newest authoritative evidence, but preserve contradictions rather than silently choosing one. Re-read source files and `git status` immediately before writing; if either changed unexpectedly, stop and reconcile with the caller.

### Concurrent Drift and Long Operations

One state-manager owns the markdown paths. Do not run parallel writers. Before and after a long command or wait, verify file mtimes, status, and current bytes; OpenCode snapshot restoration can replace files with stale content. On unexplained drift, preserve both versions, make no overwrite, and escalate.

---

## State File Safety

**NEVER use on state files**:
- `git checkout HEAD -- <file>` — HEAD may point to old commit
- `git restore <file>` — same risk
- Any destructive git command that could overwrite uncommitted state

**Safe recovery pattern**:
```bash
# 1. Find correct version
git log --oneline project-state.md
# 2. View without modifying working directory
git show <commit>:project-state.md
# 3. Apply changes through the available, authorized file-editing capability; never use Git checkout or restore as the writer.
```

**Detecting corrupted state files** — signs of reversion:
1. **Old "Last Updated" date** in file header (check against recent commits)
2. **Identical mtime** on multiple state files (single event overwrote all)
3. **Truncation** at tool markers or mid-section (snapshot restoration artifact)

---

## Initialization — Missing or Empty State Files

If `project-state.md` is missing or empty:
1. Scan available project files and directory structure
2. Identify the project domain and current phase
3. Generate initial state with `[Reconstructed from artifacts]` markers
4. Mark inferred history as reconstructed
5. Notify user and ask if they want to:
   - Identify which stored sessions are related to the current project
   - Task subagents to extract relevant data from those sessions
   - Use that data to reconstruct project-state more fully

Session-based reconstruction produces richer state than file scanning alone — session history contains decisions, rationale, and working-model evolution that project files may not capture.

---

## Recovery Back to SAMS

When SAMS becomes available again after a fallback episode:

1. **State-manager reconciliation**: State-manager reads the markdown changes made during fallback and creates corresponding SAMS entries
2. **AUDN dedup**: Uses AUDN to merge without creating duplicates of entries that already exist in the database
3. **Lifecycle closeout**: Follow `/state-migration` ten-check, exclusive neutral-hold, exact-adopted, and fresh-validation protocol. `state_source` is compatibility metadata, never authority.
4. **Verify**: Confirm exact adopted authority, responsive tools, and normal injection in a fresh session before freezing markdown again.

The markdown state files are retained as historical record — they are NOT deleted after migration back to SAMS.

---

## Exact Result Contract

After each operation, report: selected mode and authority; sources read and freshness evidence; exact files changed; concise diff summary; commit hash and exact staged paths; unresolved conflicts; partial results; and reconciliation/recovery needs. Report failure as plainly as success. Never claim both backends succeeded when only one did.
