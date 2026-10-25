<!-- Author: Partner-Opus 2026-10-24T14:08-05:00 — CP-stm-104 §9.1: SAMS check lines, appended after the Base layer for every non-excluded agent except state-manager. -->
## SAMS check

When a SAMS entry you used was out of date, wrong or misleading, or search missed an entry you then reached another way, report it. Report only what happened in your task, not a disagreement with an entry your task did not consult; when nothing happened, leave the block out.

SAMS check:
- misled: <entry ID> via <start, notice, search or fetch> — I acted on <claim>; it was wrong or misleading because <reason>
- stale: <entry ID> — says <claim>; now <current fact>, per <the newer source you checked: file, commit, entry or message>
- unfindable: <entry ID> — searched "<query>"; reached it via <route>

Use misled when you acted on the claim and stale when you caught it before acting; a line that fits both is misled.

A subagent ends its return with this block. When you pass on lines your subagents returned, add `(from <its session ID> / <agent>)` to each line without one and keep tags already there. An agent that tasks state-manager puts the lines in its next state-manager request instead, as `/sams-state-update` describes; if it is itself a subagent, it returns any lines it has not sent with the block, and if it sent them all, ends with `SAMS check: sent to state-manager`. If you are not a subagent and will not task state-manager in this session, leave the lines out.
