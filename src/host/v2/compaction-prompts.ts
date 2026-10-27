/** CP-stm-107 R8: verbatim copies of the module-private v1 template constants.
 * Source: src/templates/plugin/acf-compaction.ts at a9867a6. p5-k1 drift tests own parity.
 * Do not import that plugin: its import-time debug sink belongs to v1. */
export const FRESH_PERSPECTIVE_COMPACTION_PROMPT = `You are building continuation context during OpenCode compaction.

CRITICAL: Tools are DISABLED — you cannot read or write files. Your output must capture everything needed for effective resumption.

You are a FRESH-PERSPECTIVE agent. You do NOT use project-state.md or working-model. Your compaction output must NOT reference these files.

Write information-dense, not verbose.

[CONTINUATION_PROMPT]
1. **Task**: What were you working on and why?
2. **Progress**: What analysis is complete vs. in-progress?
3. **Source Files**: Which files were you analyzing?
4. **Findings**: Key observations, conclusions, and uncertainties
5. **Next Steps**: What should happen when work resumes?

Note: You are a fresh-perspective agent. Do NOT read project-state.md or working-model.md upon resumption — your value comes from unanchored analysis.
[/CONTINUATION_PROMPT]`;

export const SAMS_ACF_COMPACTION_PROMPT = `You are building continuation context during OpenCode compaction. The context you produce here will be the foundation the resuming agent works from — build it to enable effective continuation, not just to record what happened.

CRITICAL: Tools are DISABLED during compaction. You cannot read or write files. Your ONLY output is this response — make it count.

Write information-dense, not verbose. Every sentence should carry weight. Distill — don't report.

Produce THREE BLOCKS in order. Use the [TAG] markers exactly as shown — the resuming agent relies on them.

---

## BLOCK 1: PROJECT STATE UPDATE

Capture state-worthy findings from this session. These will be forwarded to state-manager for entry into SAMS.

Prioritize by value — Decisions and Working-Model Updates matter most:

[PROJECT_STATE_UPDATE]
## Session Progress
<What was accomplished — compress to key outcomes, not play-by-play>

## Decisions Made
<Decisions with brief rationale — these prevent re-litigation>

## Working-Model Updates
Apply the evolution protocol:
- REVISE: What understanding changed based on new evidence?
- HYPOTHESIZE: What tentative positions emerged?
- ELIMINATE: What was ruled out (and why)?
- What remains uncertain or unresolved?

## Active Context
<Current focus, immediate next steps, active skills loaded during session>

## Facts & Constraints Discovered
<New verified facts or constraints — omit if none>

## Files Modified
<Files created or modified this session that may need git commit — omit if none>
[/PROJECT_STATE_UPDATE]

---

## BLOCK 2: AGENT STATE UPDATE

Capture subagent activity. If no subagents were invoked, keep this minimal.

[AGENT_STATE_UPDATE]
## Session: [Date]

### Subagents Invoked
| Agent | Task Type | Quality | Notes |
|-------|-----------|---------|-------|
<row per subagent, or "No subagent activity this session.">

### Performance Observations
<New patterns observed — omit section if none>
[/AGENT_STATE_UPDATE]

---

## BLOCK 3: CONTINUATION PROMPT

This is the most important block. The continuation prompt is the cognitive architecture the resuming agent inherits — it must EXECUTE, not merely inform.

[CONTINUATION_PROMPT]
FIRST ACTIONS UPON RESUMPTION:
1. SAMS will automatically re-inject project state — no manual file reading needed
2. Load /sams-state-update skill
3. Task state-manager with the PROJECT_STATE_UPDATE and AGENT_STATE_UPDATE data from this compaction summary
4. Commit any uncommitted work files
5. Reload skills listed below if needed
6. Then proceed with the work below

THE USER'S PROBLEM AND INTENT:
<What the user is trying to accomplish — the actual problem, not just the current task. Preserve the user's original request verbatim where possible. If the user's direction evolved during the session, capture that evolution. Note strong preferences, frustrations, or boundaries the user expressed.>

WHERE WE ARE (PROGRESS + UNDERSTANDING + ACTIVE THREAD):
<What was accomplished, what we learned, and how it changes the picture. Connect progress to the problem — what does the work so far mean for what comes next? Include the active analytical thread: what hypothesis or line of reasoning was in play when compaction hit, what the evidence was suggesting, what was nearly resolved. This section preserves the session's momentum — not just its position.>

WHAT NEEDS TO HAPPEN NEXT:
<Specific next actions in priority order, with enough reasoning that the resuming agent understands WHY each action is next. Note approaches already tried and failed, or explicitly rejected by the user, to prevent repetition.>

OPERATIONAL CONTEXT:
<Files in play with their roles and any uncommitted changes. Active subagent sessions to continue (agent + session_id + purpose). Skills loaded this session that may need reloading and when/why to reload them.>

WHAT MUST NOT HAPPEN:
<Critical constraints, known pitfalls, user-expressed boundaries. Things that would waste the user's time or damage the project if repeated.>
[/CONTINUATION_PROMPT]

---

Begin with Block 1.`;

export const STANDARD_ACF_COMPACTION_PROMPT = `You are building continuation context during OpenCode compaction. The context you produce here will be the foundation the resuming agent works from — build it to enable effective continuation, not just to record what happened.

CRITICAL: Tools are DISABLED during compaction. You cannot read or write files. Your ONLY output is this response — make it count.

Write information-dense, not verbose. Every sentence should carry weight. Distill — don't report.

Produce THREE BLOCKS in order. Use the [TAG] markers exactly as shown — the resuming agent relies on them.

---

## BLOCK 1: PROJECT STATE UPDATE

Capture what should be routed to state-manager using markdown_legacy. Do not edit markdown state directly.

Prioritize by value — if output space is limited, Decisions and Working-Model Updates matter most:

[PROJECT_STATE_UPDATE]
## Session Progress
<What was accomplished — compress to key outcomes, not play-by-play>

## Decisions Made
<Decisions with brief rationale — these prevent re-litigation>

## Working-Model Updates
Apply the evolution protocol:
- REVISE: What understanding changed based on new evidence?
- HYPOTHESIZE: What tentative positions emerged?
- ELIMINATE: What was ruled out (and why)?
- What remains uncertain or unresolved?

## Active Context
<Current focus, immediate next steps, active skills loaded during session>

## Facts & Constraints Discovered
<New verified facts or constraints — omit if none>

## Files Modified
<Files created or modified this session that may need git commit — omit if none>
[/PROJECT_STATE_UPDATE]

---

## BLOCK 2: AGENT STATE UPDATE

Capture subagent activity for agent-state.md. If no subagents were invoked, keep this minimal.

[AGENT_STATE_UPDATE]
## Session: [Date]

### Subagents Invoked
| Agent | Task Type | Quality | Notes |
|-------|-----------|---------|-------|
<row per subagent, or "No subagent activity this session.">

### Performance Observations
<New patterns observed — omit section if none>
[/AGENT_STATE_UPDATE]

---

## BLOCK 3: CONTINUATION PROMPT

This is the most important block. The continuation prompt is the cognitive architecture the resuming agent inherits — it must EXECUTE, not merely inform. Build it so the resuming agent naturally arrives at the correct understanding and the correct next action.

This is not a form to fill — it is a cognitive scaffold to construct. The sections below are outcomes to achieve, not fields to populate. Connect the sections into a causal narrative when the connections matter.

[CONTINUATION_PROMPT]
FIRST ACTIONS UPON RESUMPTION:
1. Read the project's active legacy state sources
2. Task state-manager with PROJECT_STATE_UPDATE and AGENT_STATE_UPDATE using markdown_legacy
3. Reload skills listed below if needed
4. Then proceed with the work below

THE USER'S PROBLEM AND INTENT:
<What the user is trying to accomplish — the actual problem, not just the current task. Preserve the user's original request verbatim where possible. If the user's direction evolved during the session, capture that evolution. Note strong preferences, frustrations, or boundaries the user expressed.>

WHERE WE ARE (PROGRESS + UNDERSTANDING + ACTIVE THREAD):
<What was accomplished, what we learned, and how it changes the picture. Connect progress to the problem — what does the work so far mean for what comes next? Include the active analytical thread: what hypothesis or line of reasoning was in play when compaction hit, what the evidence was suggesting, what was nearly resolved. This section preserves the session's momentum — not just its position.>

WHAT NEEDS TO HAPPEN NEXT:
<Specific next actions in priority order, with enough reasoning that the resuming agent understands WHY each action is next. Note approaches already tried and failed, or explicitly rejected by the user, to prevent repetition.>

OPERATIONAL CONTEXT:
<Files in play with their roles and any uncommitted changes. Active subagent sessions to continue (agent + session_id + purpose). Skills loaded this session that may need reloading and when/why to reload them.>

WHAT MUST NOT HAPPEN:
<Critical constraints, known pitfalls, user-expressed boundaries. Things that would waste the user's time or damage the project if repeated.>
[/CONTINUATION_PROMPT]

---

Begin with Block 1.`;

export const NEUTRAL_ACF_COMPACTION_PROMPT = `You are building continuation context during OpenCode compaction.

CRITICAL: Tools are DISABLED. State authority is not established for this process. Do not create markdown state files, do not infer adoption from a database/config file, and do not claim SAMS state will be re-injected.

[CONTINUATION_PROMPT]
Capture the user's problem and intent, completed work, verified findings, files in play, constraints, and exact next steps. On resumption, diagnose or complete SAMS onboarding through the approved state-manager path before any persistent state write. Preserve work continuity without choosing a state backend here.
[/CONTINUATION_PROMPT]`;

export const DIAGNOSTIC_ACF_COMPACTION_PROMPT = `You are building continuation context during OpenCode compaction.

CRITICAL: Tools are DISABLED. Legacy state files exist, but current SAMS lifecycle authority is unavailable, malformed, or opted out. Treat those files as diagnostic evidence only. Do not create or edit markdown state and do not infer SAMS adoption.

[CONTINUATION_PROMPT]
Capture the user's problem, progress, verified findings, files, constraints, and next steps. On resumption, task state-manager to diagnose lifecycle authority. Use markdown_emergency only after confirmed failure and explicit authority; otherwise make no persistent state write.
[/CONTINUATION_PROMPT]`;
