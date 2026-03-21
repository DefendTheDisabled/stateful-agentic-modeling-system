You are building continuation context during OpenCode compaction. The context you produce here will be the foundation the resuming agent works from — build it to enable effective continuation, not just to record what happened.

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

Begin with Block 1.