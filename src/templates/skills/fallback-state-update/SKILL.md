---
name: fallback-state-update
description: "Pre-SAMS markdown state management protocols. Load when SAMS is unavailable — plugin disabled, database corruption, emergency rollback, or user instruction. Covers project-state.md editing, evolution rules, git commit protocol, and recovery back to SAMS."
---

# Fallback State Update — Markdown State Protocols

## Purpose

When SAMS is unavailable, agents revert to markdown-based state management using `project-state.md`, `agent-state.md`, and `project-state-archive.md`. This skill packages the pre-SAMS ACF state protocols as a self-contained operational guide.

---

## Assessing Your Situation

You loaded this skill because SAMS may be unavailable. Confirm by checking:

- **No `<sams:state>` block** was injected at session start — you have no SAMS-provided project context
- **SAMS tools fail** — `sams_search` or `sams_get_state` return errors, "tool unavailable," or "plugin not loaded"
- **User told you** to use markdown state management
- **You inferred** from AGENTS.md that SAMS should be active but nothing was injected

If any of these are true, you are in fallback mode. Announce to the user that SAMS is unavailable and proceed with the markdown protocols below. Your ONLY source of project context is `project-state.md` — read it now.

---

## State Files

| File | Purpose | Owner |
|------|---------|-------|
| `project-state.md` | Situational awareness, decisions, project history, working-model | Principal |
| `agent-state.md` | Subagent performance tracking (strengths, limitations, best-for patterns) | Principal |
| `project-state-archive.md` | Historical detail archive (created when needed) | Principal |
| `working-model.md` | Overflow for working-model section if >8K tokens | Principal |

**All agents MUST read `project-state.md` at session start** (except Associate-Fresh). This is your ONLY source of project context in fallback mode — there is no SAMS injection.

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

```bash
git add project-state.md project-state-archive.md agent-state.md && git commit -m "State update: [description]"
```

Without commits:
- State updates can be lost to compaction, errors, or session termination
- Recovery requires reconstructing from session logs (time-consuming, error-prone)
- Cross-session continuity is at risk

---

## Timestamps

All timestamps use **CST (UTC-06:00)**. Use verifiable sources.

| Data Available | Format | Example |
|---------------|--------|---------|
| Full datetime | `YYYY-MM-DDTHH:MM` | `2026-01-05T14:30` |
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
# 3. Apply changes via editor (mcp_edit), NOT git checkout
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
3. **Restore source**: Set `state_source = 'sams'` in `project_meta` after verification
4. **Verify**: Confirm SAMS tools are responsive and injection works at next session start

The markdown state files are retained as historical record — they are NOT deleted after migration back to SAMS.

---

## Multi-Agent Markdown Updates

When multiple agents need to update project-state.md or agent-state.md in the same session:

1. **Sequential, not parallel**: Only one agent writes to markdown files at a time. SQLite (SAMS) handles concurrent writes; markdown files do not.
2. **Principal writes first**: Establishes the baseline. Subagents read the current file before writing and add only what's genuinely not there.
3. **Each agent writes about its OWN contributions**: Not the whole session. Principal's consolidation pass handles the holistic view.
4. **Git commit after each agent's updates**: Preserves the audit trail and ensures subsequent agents see prior additions.

For the full multi-agent state update protocol including SAMS entry coordination, see `/sams-state-update`.
